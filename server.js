const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const mimeTypes = require('mime-types');

// Load configuration
const config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// State management
const tvStates = {};
const connectedClients = {
  tvs: new Map(),
  controls: new Set()
};

// Initialize TV states
config.tvs.forEach(tv => {
  tvStates[tv.id] = {
    id: tv.id,
    name: tv.name,
    currentSource: null,
    status: 'disconnected',
    lastHeartbeat: null,
    playbackState: 'stopped'
  };
});

// Middleware
app.use(express.json());
app.use(express.static('public'));

// Logging utility
function log(message, level = 'INFO') {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] [${level}] ${message}`;
  console.log(logMessage);
  
  // Append to log file
  const logDir = './logs';
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir);
  }
  fs.appendFileSync(
    path.join(logDir, 'system.log'),
    logMessage + '\n'
  );
}

// Scan video directory
function scanVideoDirectory() {
  const videosDir = config.videos.directory;
  
  if (!fs.existsSync(videosDir)) {
    fs.mkdirSync(videosDir, { recursive: true });
    log('Created videos directory');
  }
  
  const files = fs.readdirSync(videosDir);
  const videos = files
    .filter(file => {
      const ext = path.extname(file).toLowerCase();
      return config.videos.supportedFormats.includes(ext);
    })
    .map((file, index) => ({
      id: `video${index + 1}`,
      name: path.basename(file, path.extname(file)),
      filename: file,
      path: `/videos/${file}`,
      size: fs.statSync(path.join(videosDir, file)).size
    }));
  
  log(`Found ${videos.length} video files`);
  return videos;
}

// Get available sources
function getAvailableSources() {
  const videos = scanVideoDirectory();
  const streams = config.mediamtx.streams.map(stream => ({
    id: stream.id,
    name: stream.name,
    type: 'stream',
    url: `http://${config.mediamtx.host}:${config.mediamtx.port}${stream.path}/index.m3u8`
  }));
  
  const videoSources = videos.map(video => ({
    id: video.id,
    name: video.name,
    type: 'video',
    url: video.path
  }));
  
  return [...streams, ...videoSources];
}

// WebSocket connection handler
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const clientType = url.searchParams.get('type');
  const tvId = url.searchParams.get('id');
  
  log(`WebSocket connection: type=${clientType}, tvId=${tvId}`);
  
  if (clientType === 'tv' && tvId) {
    const id = parseInt(tvId);
    connectedClients.tvs.set(id, ws);
    tvStates[id].status = 'connected';
    tvStates[id].lastHeartbeat = Date.now();
    
    ws.tvId = id;
    ws.clientType = 'tv';
    
    // Send current state to TV
    ws.send(JSON.stringify({
      type: 'init',
      config: config.player,
      currentSource: tvStates[id].currentSource
    }));
    
    log(`TV ${id} connected`);
  } else if (clientType === 'control') {
    connectedClients.controls.add(ws);
    ws.clientType = 'control';
    
    // Send current state to control panel
    ws.send(JSON.stringify({
      type: 'state',
      tvStates: tvStates,
      sources: getAvailableSources()
    }));
    
    log('Control panel connected');
  }
  
  // Message handler
  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      handleWebSocketMessage(ws, data);
    } catch (error) {
      log(`WebSocket message error: ${error.message}`, 'ERROR');
    }
  });
  
  // Connection close handler
  ws.on('close', () => {
    if (ws.clientType === 'tv' && ws.tvId) {
      connectedClients.tvs.delete(ws.tvId);
      tvStates[ws.tvId].status = 'disconnected';
      log(`TV ${ws.tvId} disconnected`);
      broadcastToControls({ type: 'state', tvStates });
    } else if (ws.clientType === 'control') {
      connectedClients.controls.delete(ws);
      log('Control panel disconnected');
    }
  });
  
  ws.on('error', (error) => {
    log(`WebSocket error: ${error.message}`, 'ERROR');
  });
});

// Handle WebSocket messages
function handleWebSocketMessage(ws, data) {
  switch (data.type) {
    case 'heartbeat':
      if (ws.tvId) {
        tvStates[ws.tvId].lastHeartbeat = Date.now();
        tvStates[ws.tvId].playbackState = data.playbackState || 'unknown';
        ws.send(JSON.stringify({ type: 'heartbeat_ack' }));
      }
      break;
      
    case 'change_source':
      if (data.tvId && data.sourceId) {
        changeSource(data.tvId, data.sourceId);
      }
      break;
      
    case 'status_update':
      if (ws.tvId) {
        tvStates[ws.tvId].playbackState = data.playbackState;
        tvStates[ws.tvId].error = data.error;
        broadcastToControls({ type: 'state', tvStates });
      }
      break;
      
    case 'request_state':
      if (ws.clientType === 'control') {
        ws.send(JSON.stringify({
          type: 'state',
          tvStates: tvStates,
          sources: getAvailableSources()
        }));
      }
      break;
      
    default:
      log(`Unknown message type: ${data.type}`, 'WARN');
  }
}

// Change source for a TV
function changeSource(tvId, sourceId) {
  const sources = getAvailableSources();
  const source = sources.find(s => s.id === sourceId);
  
  if (!source) {
    log(`Source not found: ${sourceId}`, 'ERROR');
    return;
  }
  
  tvStates[tvId].currentSource = source;
  log(`TV ${tvId} source changed to ${source.name}`);
  
  // Send to TV
  const tvWs = connectedClients.tvs.get(tvId);
  if (tvWs && tvWs.readyState === WebSocket.OPEN) {
    tvWs.send(JSON.stringify({
      type: 'change_source',
      source: source
    }));
  }
  
  // Broadcast to all control panels
  broadcastToControls({ type: 'state', tvStates });
}

// Broadcast to all control panels
function broadcastToControls(data) {
  const message = JSON.stringify(data);
  connectedClients.controls.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// API Routes
app.get('/api/sources', (req, res) => {
  res.json(getAvailableSources());
});

app.get('/api/tvs', (req, res) => {
  res.json(tvStates);
});

app.post('/api/tv/:id/source', (req, res) => {
  const tvId = parseInt(req.params.id);
  const { sourceId } = req.body;
  
  if (!tvStates[tvId]) {
    return res.status(404).json({ error: 'TV not found' });
  }
  
  changeSource(tvId, sourceId);
  res.json({ success: true, state: tvStates[tvId] });
});

// Video streaming with optimized range support for buffering
app.get('/videos/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(config.videos.directory, filename);
  
  if (!fs.existsSync(filePath)) {
    log(`Video not found: ${filename}`, 'ERROR');
    return res.status(404).send('Video not found');
  }
  
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  
  // Optimized chunk size for better buffering (2MB instead of default)
  const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB chunks
  
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + CHUNK_SIZE - 1, fileSize - 1);
    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(filePath, { start, end, highWaterMark: 512 * 1024 });
    const head = {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': mimeTypes.lookup(filename) || 'video/mp4',
      'Cache-Control': 'public, max-age=3600',
      'Connection': 'keep-alive'
    };
    
    res.writeHead(206, head);
    file.pipe(res);
    
    file.on('error', (err) => {
      log(`Stream error for ${filename}: ${err.message}`, 'ERROR');
      if (!res.headersSent) {
        res.status(500).end();
      }
    });
  } else {
    const head = {
      'Content-Length': fileSize,
      'Content-Type': mimeTypes.lookup(filename) || 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
      'Connection': 'keep-alive'
    };
    
    res.writeHead(200, head);
    const stream = fs.createReadStream(filePath, { highWaterMark: 512 * 1024 });
    stream.pipe(res);
    
    stream.on('error', (err) => {
      log(`Stream error for ${filename}: ${err.message}`, 'ERROR');
      if (!res.headersSent) {
        res.status(500).end();
      }
    });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    tvs: Object.values(tvStates).map(tv => ({
      id: tv.id,
      status: tv.status,
      playbackState: tv.playbackState
    }))
  });
});

// Heartbeat monitor
setInterval(() => {
  const now = Date.now();
  const timeout = 30000; // 30 seconds
  
  Object.values(tvStates).forEach(tv => {
    if (tv.status === 'connected' && tv.lastHeartbeat) {
      if (now - tv.lastHeartbeat > timeout) {
        tv.status = 'timeout';
        log(`TV ${tv.id} heartbeat timeout`, 'WARN');
        broadcastToControls({ type: 'state', tvStates });
      }
    }
  });
}, 10000);

// Start server
const PORT = config.server.port;
const HOST = config.server.host;

server.listen(PORT, HOST, () => {
  log(`=================================================`);
  log(`Video Distribution System Started`);
  log(`Server: http://${HOST}:${PORT}`);
  log(`Control Panel: http://${HOST}:${PORT}/control.html`);
  log(`TV URLs:`);
  config.tvs.forEach(tv => {
    log(`  TV ${tv.id}: http://${HOST}:${PORT}/tv.html?id=${tv.id}`);
  });
  log(`=================================================`);
});

// Graceful shutdown
process.on('SIGINT', () => {
  log('Shutting down gracefully...');
  server.close(() => {
    log('Server closed');
    process.exit(0);
  });
});

process.on('uncaughtException', (error) => {
  log(`Uncaught exception: ${error.message}`, 'ERROR');
  log(error.stack, 'ERROR');
});

process.on('unhandledRejection', (reason, promise) => {
  log(`Unhandled rejection: ${reason}`, 'ERROR');
});
