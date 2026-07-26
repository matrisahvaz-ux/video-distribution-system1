(function() {
  'use strict';
  
  // State
  let ws = null;
  let tvStates = {};
  let availableSources = [];
  let reconnectAttempts = 0;
  const maxReconnectAttempts = 10;
  
  // DOM elements
  const tvGrid = document.getElementById('tv-grid');
  const connectionIndicator = document.getElementById('connection-indicator');
  const connectionText = document.getElementById('connection-text');
  const connectedCount = document.getElementById('connected-count');
  const lastUpdate = document.getElementById('last-update');
  const sourcesList = document.getElementById('sources-list');
  const serverInfo = document.getElementById('server-info');
  const mediamtxInfo = document.getElementById('mediamtx-info');
  
  // Initialize
  function init() {
    log('Initializing Control Panel');
    connectWebSocket();
    updateSystemInfo();
  }
  
  // WebSocket connection
  function connectWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}?type=control`;
    
    log('Connecting to WebSocket', wsUrl);
    updateConnectionStatus('connecting');
    
    ws = new WebSocket(wsUrl);
    
    ws.onopen = () => {
      log('WebSocket connected');
      updateConnectionStatus('connected');
      reconnectAttempts = 0;
      
      // Request current state
      ws.send(JSON.stringify({ type: 'request_state' }));
    };
    
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        handleWebSocketMessage(data);
      } catch (error) {
        log('WebSocket message error', error);
      }
    };
    
    ws.onerror = (error) => {
      log('WebSocket error', error);
      updateConnectionStatus('error');
    };
    
    ws.onclose = () => {
      log('WebSocket closed');
      updateConnectionStatus('disconnected');
      
      // Attempt reconnection
      if (reconnectAttempts < maxReconnectAttempts) {
        reconnectAttempts++;
        const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000);
        log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
        setTimeout(connectWebSocket, delay);
      }
    };
  }
  
  // Handle WebSocket messages
  function handleWebSocketMessage(data) {
    switch (data.type) {
      case 'state':
        if (data.tvStates) {
          tvStates = data.tvStates;
          renderTVControls();
          updateConnectedCount();
        }
        if (data.sources) {
          availableSources = data.sources;
          renderSources();
        }
        updateLastUpdate();
        break;
        
      default:
        log('Unknown message type', data.type);
    }
  }
  
  // Render TV controls
  function renderTVControls() {
    tvGrid.innerHTML = '';
    
    Object.values(tvStates).forEach(tv => {
      const card = createTVCard(tv);
      tvGrid.appendChild(card);
    });
  }
  
  // Create TV card
  function createTVCard(tv) {
    const card = document.createElement('div');
    card.className = 'tv-card';
    card.innerHTML = `
      <div class="tv-header">
        <div class="tv-title">${tv.name}</div>
        <div class="tv-status ${tv.status}">${tv.status}</div>
      </div>
      
      <div class="tv-control">
        <label for="source-${tv.id}">Select Source:</label>
        <select id="source-${tv.id}" ${tv.status !== 'connected' ? 'disabled' : ''}>
          <option value="">-- Select Source --</option>
          ${availableSources.map(source => `
            <option value="${source.id}" ${tv.currentSource?.id === source.id ? 'selected' : ''}>
              ${source.name} (${source.type})
            </option>
          `).join('')}
        </select>
      </div>
      
      <div class="tv-info">
        <div class="tv-info-item">
          <span class="label">Current Source:</span>
          <span class="value">${tv.currentSource ? tv.currentSource.name : 'None'}</span>
        </div>
        <div class="tv-info-item">
          <span class="label">Playback State:</span>
          <span class="value">
            <span class="playback-state ${tv.playbackState}">${tv.playbackState || 'unknown'}</span>
          </span>
        </div>
        <div class="tv-info-item">
          <span class="label">Last Heartbeat:</span>
          <span class="value">${tv.lastHeartbeat ? formatTime(tv.lastHeartbeat) : 'Never'}</span>
        </div>
      </div>
    `;
    
    // Add event listener to select
    const select = card.querySelector(`#source-${tv.id}`);
    select.addEventListener('change', (e) => {
      handleSourceChange(tv.id, e.target.value);
    });
    
    return card;
  }
  
  // Handle source change
  function handleSourceChange(tvId, sourceId) {
    if (!sourceId) return;
    
    log(`Changing TV ${tvId} to source ${sourceId}`);
    
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'change_source',
        tvId: tvId,
        sourceId: sourceId
      }));
    }
  }
  
  // Render sources
  function renderSources() {
    sourcesList.innerHTML = '';
    
    availableSources.forEach(source => {
      const item = document.createElement('div');
      item.className = 'source-item';
      item.innerHTML = `
        <div class="source-name">${source.name}</div>
        <div class="source-type ${source.type}">${source.type}</div>
      `;
      sourcesList.appendChild(item);
    });
  }
  
  // Update connection status
  function updateConnectionStatus(status) {
    connectionIndicator.className = `indicator ${status === 'connected' ? 'connected' : 'disconnected'}`;
    
    const statusText = {
      'connecting': 'Connecting...',
      'connected': 'Connected',
      'disconnected': 'Disconnected',
      'error': 'Connection Error'
    };
    
    connectionText.textContent = statusText[status] || status;
  }
  
  // Update connected count
  function updateConnectedCount() {
    const connected = Object.values(tvStates).filter(tv => tv.status === 'connected').length;
    const total = Object.keys(tvStates).length;
    connectedCount.textContent = `${connected}/${total}`;
  }
  
  // Update last update time
  function updateLastUpdate() {
    const now = new Date();
    lastUpdate.textContent = now.toLocaleTimeString();
  }
  
  // Update system info
  function updateSystemInfo() {
    serverInfo.textContent = window.location.host;
    // MediaMTX info would come from config if needed
  }
  
  // Format time
  function formatTime(timestamp) {
    const date = new Date(timestamp);
    return date.toLocaleTimeString();
  }
  
  // Logging
  function log(...args) {
    console.log('[Control]', ...args);
  }
  
  // Initialize on load
  window.addEventListener('load', init);
  
  // Cleanup on unload
  window.addEventListener('beforeunload', () => {
    if (ws) {
      ws.close();
    }
  });
})();
