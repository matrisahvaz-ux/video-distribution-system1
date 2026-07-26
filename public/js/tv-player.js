(function() {
  'use strict';
  
  // Get TV ID from URL
  const urlParams = new URLSearchParams(window.location.search);
  const tvId = parseInt(urlParams.get('id'));
  
  if (!tvId) {
    alert('TV ID not specified in URL');
    return;
  }
  
  // DOM elements
  const video = document.getElementById('video');
  const loading = document.getElementById('loading');
  const statusDiv = document.getElementById('status');
  
  // Player state
  let ws = null;
  let hls = null;
  let currentSource = null;
  let config = null;
  
  // Monitoring state
  let lastCurrentTime = 0;
  let freezeCheckTimer = null;
  let bufferCheckTimer = null;
  let heartbeatTimer = null;
  let reconnectAttempts = 0;
  let isBuffering = false;
  let lastBufferTime = 0;
  
  // Pre-buffering state for local videos
  let preBufferTimer = null;
  let preBufferFallbackTimer = null;
  
  // Initialize
  function init() {
    log('Initializing TV Player', tvId);
    connectWebSocket();
    setupVideoEventListeners();
    startHeartbeat();
  }
  
  // WebSocket connection
  function connectWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}?type=tv&id=${tvId}`;
    
    log('Connecting to WebSocket', wsUrl);
    showStatus('Connecting to server...', 'warning');
    
    ws = new WebSocket(wsUrl);
    
    ws.onopen = () => {
      log('WebSocket connected');
      showStatus('Connected', 'success');
      reconnectAttempts = 0;
      hideLoading();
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
      showStatus('Connection error', 'error');
    };
    
    ws.onclose = () => {
      log('WebSocket closed');
      showStatus('Disconnected from server', 'error');
      
      // Attempt reconnection
      if (reconnectAttempts < (config?.maxReconnectAttempts || 10)) {
        reconnectAttempts++;
        const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000);
        log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
        setTimeout(connectWebSocket, delay);
      } else {
        showStatus('Connection lost. Please refresh the page.', 'error');
      }
    };
  }
  
  // Handle WebSocket messages
  function handleWebSocketMessage(data) {
    switch (data.type) {
      case 'init':
        config = data.config;
        log('Received config', config);
        if (data.currentSource) {
          loadSource(data.currentSource);
        }
        break;
        
      case 'change_source':
        log('Changing source', data.source);
        loadSource(data.source);
        break;
        
      case 'heartbeat_ack':
        // Server acknowledged heartbeat
        break;
        
      default:
        log('Unknown message type', data.type);
    }
  }
  
  // Load source (stream or video)
  function loadSource(source) {
    log('Loading source', source);
    showStatus(`Loading ${source.name}...`, 'warning');
    showLoading();
    
    currentSource = source;
    
    // Clean up existing player
    if (hls) {
      hls.destroy();
      hls = null;
    }
    
    // Stop monitoring
    stopMonitoring();
    
    // Clear pre-buffer timers
    clearPreBufferTimers();
    
    // Reset video element
    video.pause();
    video.removeAttribute('src');
    video.load();
    
    if (source.type === 'stream') {
      loadHLSStream(source.url);
    } else if (source.type === 'video') {
      loadVideoFile(source.url);
    }
  }
  
  // Load HLS stream
  function loadHLSStream(url) {
    if (!Hls.isSupported()) {
      log('HLS not supported, trying native playback');
      video.src = url;
      video.play().catch(handlePlayError);
      return;
    }
    
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 90,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 60 * 1000 * 1000,
      maxBufferHole: 0.5,
      highBufferWatchdogPeriod: 2,
      nudgeOffset: 0.1,
      nudgeMaxRetry: 3,
      maxFragLookUpTolerance: 0.25,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 10,
      liveDurationInfinity: true,
      manifestLoadingTimeOut: 10000,
      manifestLoadingMaxRetry: 4,
      manifestLoadingRetryDelay: 1000,
      levelLoadingTimeOut: 10000,
      levelLoadingMaxRetry: 4,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 6,
      fragLoadingRetryDelay: 1000
    });
    
    // HLS event listeners
    hls.on(Hls.Events.MEDIA_ATTACHED, () => {
      log('HLS media attached');
    });
    
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      log('HLS manifest parsed');
      video.play().catch(handlePlayError);
    });
    
    hls.on(Hls.Events.FRAG_LOADED, () => {
      isBuffering = false;
      lastBufferTime = 0;
    });
    
    hls.on(Hls.Events.BUFFER_APPENDING, () => {
      isBuffering = false;
    });
    
    hls.on(Hls.Events.ERROR, (event, data) => {
      handleHLSError(data);
    });
    
    hls.loadSource(url);
    hls.attachMedia(video);
    
    // Start monitoring after a delay
    setTimeout(() => {
      startMonitoring();
    }, 5000);
  }
  
  // Load video file with pre-buffering optimization
  function loadVideoFile(url) {
    log('Loading video file with pre-buffering strategy');
    
    // Enable aggressive pre-buffering for local videos
    video.preload = 'auto';
    video.src = url;
    
    // Don't play immediately - wait for sufficient buffer
    let bufferReady = false;
    
    // Check buffer status periodically
    preBufferTimer = setInterval(() => {
      if (bufferReady) {
        clearInterval(preBufferTimer);
        preBufferTimer = null;
        return;
      }
      
      // Check if we have enough data buffered
      if (video.readyState >= 3) { // HAVE_FUTURE_DATA or better
        const buffered = video.buffered;
        if (buffered.length > 0) {
          const bufferedEnd = buffered.end(0);
          const bufferedAmount = bufferedEnd - video.currentTime;
          
          log(`Pre-buffer status: ${bufferedAmount.toFixed(2)}s buffered (readyState: ${video.readyState})`);
          
          // Start playing when we have at least 3 seconds buffered OR readyState is HAVE_ENOUGH_DATA
          if (bufferedAmount >= 3 || video.readyState === 4) {
            bufferReady = true;
            clearInterval(preBufferTimer);
            clearTimeout(preBufferFallbackTimer);
            preBufferTimer = null;
            preBufferFallbackTimer = null;
            
            log('Sufficient buffer available, starting playback');
            showStatus('Starting playback...', 'success');
            video.play().catch(handlePlayError);
          }
        }
      }
    }, 200);
    
    // Fallback: start playing after 5 seconds even if buffer is not optimal
    preBufferFallbackTimer = setTimeout(() => {
      if (!bufferReady && video.paused) {
        bufferReady = true;
        clearInterval(preBufferTimer);
        preBufferTimer = null;
        
        log('Pre-buffer timeout reached, starting playback anyway');
        showStatus('Starting playback...', 'warning');
        video.play().catch(handlePlayError);
      }
    }, 5000);
    
    // Start monitoring after initial buffer period
    setTimeout(() => {
      startMonitoring();
    }, 2000);
  }
  
  // Clear pre-buffer timers
  function clearPreBufferTimers() {
    if (preBufferTimer) {
      clearInterval(preBufferTimer);
      preBufferTimer = null;
    }
    if (preBufferFallbackTimer) {
      clearTimeout(preBufferFallbackTimer);
      preBufferFallbackTimer = null;
    }
  }
  
  // Handle HLS errors
  function handleHLSError(data) {
    log('HLS error', data);
    
    if (data.fatal) {
      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          log('Fatal network error, attempting recovery');
          showStatus('Network error, reconnecting...', 'error');
          sendStatusUpdate('error', 'Network error');
          
          setTimeout(() => {
            if (hls) {
              hls.startLoad();
            }
          }, 3000);
          break;
          
        case Hls.ErrorTypes.MEDIA_ERROR:
          log('Fatal media error, attempting recovery');
          showStatus('Media error, recovering...', 'error');
          sendStatusUpdate('error', 'Media error');
          
          if (hls) {
            hls.recoverMediaError();
          }
          break;
          
        default:
          log('Fatal error, reloading stream');
          showStatus('Playback error, reloading...', 'error');
          sendStatusUpdate('error', 'Fatal error');
          
          setTimeout(() => {
            if (currentSource) {
              loadSource(currentSource);
            }
          }, 5000);
          break;
      }
    }
  }
  
  // Setup video event listeners
  function setupVideoEventListeners() {
    video.addEventListener('loadstart', () => {
      log('Video loading started');
      showLoading();
    });
    
    video.addEventListener('loadedmetadata', () => {
      log('Video metadata loaded', `Duration: ${video.duration}s`);
    });
    
    video.addEventListener('loadeddata', () => {
      log('Video data loaded (first frame ready)');
    });
    
    video.addEventListener('canplay', () => {
      log('Video can play (some data buffered)');
      hideLoading();
      showStatus('Ready to play', 'success');
    });
    
    video.addEventListener('canplaythrough', () => {
      log('Video can play through (sufficient buffer)');
      hideLoading();
      showStatus('Playing', 'success');
      setTimeout(() => hideStatus(), 3000);
    });
    
    video.addEventListener('playing', () => {
      log('Video playing');
      hideLoading();
      isBuffering = false;
      sendStatusUpdate('playing');
    });
    
    video.addEventListener('pause', () => {
      log('Video paused');
      sendStatusUpdate('paused');
    });
    
    video.addEventListener('waiting', () => {
      log('Video waiting (buffering)');
      isBuffering = true;
      lastBufferTime = Date.now();
      showLoading();
      showStatus('Buffering...', 'warning');
      sendStatusUpdate('buffering');
    });
    
    video.addEventListener('stalled', () => {
      log('Video stalled');
      isBuffering = true;
      lastBufferTime = Date.now();
      showStatus('Stream stalled', 'warning');
    });
    
    video.addEventListener('suspend', () => {
      log('Video suspend (browser paused fetching)');
    });
    
    video.addEventListener('progress', () => {
      // Log buffer progress for local videos
      if (currentSource && currentSource.type === 'video') {
        const buffered = video.buffered;
        if (buffered.length > 0) {
          const bufferedEnd = buffered.end(buffered.length - 1);
          const duration = video.duration;
          if (duration > 0) {
            const percent = (bufferedEnd / duration * 100).toFixed(1);
            log(`Buffer progress: ${percent}% (${bufferedEnd.toFixed(1)}s / ${duration.toFixed(1)}s)`);
          }
        }
      }
    });
    
    video.addEventListener('error', (e) => {
      const error = video.error;
      let errorMsg = 'Video element error';
      
      if (error) {
        switch (error.code) {
          case error.MEDIA_ERR_ABORTED:
            errorMsg = 'Playback aborted';
            break;
          case error.MEDIA_ERR_NETWORK:
            errorMsg = 'Network error';
            break;
          case error.MEDIA_ERR_DECODE:
            errorMsg = 'Decode error';
            break;
          case error.MEDIA_ERR_SRC_NOT_SUPPORTED:
            errorMsg = 'Source not supported';
            break;
        }
        log('Video error details', errorMsg, error);
      }
      
      showStatus(`Playback error: ${errorMsg}`, 'error');
      sendStatusUpdate('error', errorMsg);
      
      // Attempt recovery
      setTimeout(() => {
        if (currentSource) {
          log('Attempting to reload source after error');
          loadSource(currentSource);
        }
      }, 5000);
    });
    
    video.addEventListener('ended', () => {
      log('Video ended');
      sendStatusUpdate('ended');
    });
  }
  
  // Start monitoring
  function startMonitoring() {
    log('Starting monitoring');
    
    // Freeze detection (only for streams, not local videos)
    if (currentSource && currentSource.type === 'stream') {
      freezeCheckTimer = setInterval(() => {
        checkForFreeze();
      }, config?.freezeCheckInterval || 2000);
    }
    
    // Buffer detection
    bufferCheckTimer = setInterval(() => {
      checkForBuffering();
    }, 1000);
  }
  
  // Stop monitoring
  function stopMonitoring() {
    if (freezeCheckTimer) {
      clearInterval(freezeCheckTimer);
      freezeCheckTimer = null;
    }
    
    if (bufferCheckTimer) {
      clearInterval(bufferCheckTimer);
      bufferCheckTimer = null;
    }
  }
  
  // Check for freeze
  function checkForFreeze() {
    if (video.paused || video.ended) {
      return;
    }
    
    const currentTime = video.currentTime;
    
    if (currentTime === lastCurrentTime && currentTime > 0) {
      log('Video freeze detected');
      showStatus('Playback frozen, restarting...', 'error');
      sendStatusUpdate('frozen', 'Playback frozen');
      
      // Reset stream
      setTimeout(() => {
        if (currentSource) {
          loadSource(currentSource);
        }
      }, 1000);
    }
    
    lastCurrentTime = currentTime;
  }
  
  // Check for buffering
  function checkForBuffering() {
    if (!isBuffering || !lastBufferTime) {
      return;
    }
    
    const bufferDuration = Date.now() - lastBufferTime;
    // Longer timeout for local videos (10s), shorter for streams (5s)
    const bufferTimeout = currentSource && currentSource.type === 'video' 
      ? 10000 
      : (config?.bufferTimeout || 5000);
    
    if (bufferDuration > bufferTimeout) {
      log(`Buffer timeout exceeded: ${bufferDuration}ms`);
      showStatus('Buffer timeout, reloading...', 'error');
      sendStatusUpdate('buffer_timeout', 'Buffer timeout');
      
      isBuffering = false;
      lastBufferTime = 0;
      
      // Reset stream
      if (currentSource) {
        loadSource(currentSource);
      }
    }
  }
  
  // Handle play error
  function handlePlayError(error) {
    log('Play error', error);
    
    // Try to unmute and play again
    if (error.name === 'NotAllowedError') {
      log('Autoplay blocked, unmuting and retrying');
      video.muted = false;
      setTimeout(() => {
        video.play().catch(e => {
          log('Retry play failed', e);
          showStatus('Autoplay blocked', 'error');
        });
      }, 1000);
    }
  }
  
  // Start heartbeat
  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      sendHeartbeat();
    }, config?.healthCheckInterval || 10000);
  }
  
  // Send heartbeat
  function sendHeartbeat() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      const playbackState = video.paused ? 'paused' : 
                           video.ended ? 'ended' : 
                           isBuffering ? 'buffering' : 'playing';
      
      ws.send(JSON.stringify({
        type: 'heartbeat',
        playbackState: playbackState,
        currentTime: video.currentTime,
        duration: video.duration
      }));
    }
  }
  
  // Send status update
  function sendStatusUpdate(playbackState, error = null) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'status_update',
        playbackState: playbackState,
        error: error,
        currentTime: video.currentTime,
        duration: video.duration
      }));
    }
  }
  
  // UI helpers
  function showStatus(message, type = 'info') {
    statusDiv.textContent = message;
    statusDiv.className = `show ${type}`;
  }
  
  function hideStatus() {
    statusDiv.className = '';
  }
  
  function showLoading() {
    loading.style.display = 'block';
  }
  
  function hideLoading() {
    loading.style.display = 'none';
  }
  
  // Logging
  function log(...args) {
    console.log(`[TV${tvId}]`, ...args);
  }
  
  // Prevent screen sleep (attempt)
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
        log('Wake lock acquired');
      }
    } catch (err) {
      log('Wake lock error', err);
    }
  }
  
  // Request wake lock on visibility change
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
    }
  });
  
  // Initialize on load
  window.addEventListener('load', () => {
    init();
    requestWakeLock();
  });
  
  // Cleanup on unload
  window.addEventListener('beforeunload', () => {
    stopMonitoring();
    clearPreBufferTimers();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    if (hls) {
      hls.destroy();
    }
    if (ws) {
      ws.close();
    }
  });
})();
