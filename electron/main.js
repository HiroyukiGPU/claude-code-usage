const { app, BrowserWindow, Menu, dialog } = require('electron');
const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');

const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8'
};

let mainWindow;
let server;
let serverUrl;

function getAppAssetPath(...parts) {
  const baseDir = app.isPackaged
    ? path.join(process.resourcesPath, 'app')
    : app.getAppPath();
  return path.join(baseDir, ...parts);
}

function getPythonScriptPath() {
  return getAppAssetPath('process_data.py');
}

function getIndexHtmlPath() {
  return getAppAssetPath('index.html');
}

function getGeneratedDataPath() {
  return path.join(app.getPath('userData'), 'data.json');
}

function runPython(scriptPath, outputPath) {
  return new Promise((resolve, reject) => {
    const candidates = process.platform === 'win32'
      ? ['python', 'py']
      : ['python3', 'python'];

    const tryNext = (index, lastError) => {
      if (index >= candidates.length) {
        reject(lastError || new Error('Python was not found.'));
        return;
      }

      const command = candidates[index];
      const child = spawn(command, [scriptPath], {
        env: {
          ...process.env,
          CLAUDE_VIS_OUTPUT_FILE: outputPath
        }
      });

      let stdout = '';
      let stderr = '';
      let spawnError;

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', (error) => {
        spawnError = error;
      });

      child.on('close', (code) => {
        if (spawnError && spawnError.code === 'ENOENT') {
          tryNext(index + 1, spawnError);
          return;
        }
        if (code === 0) {
          resolve({ stdout, stderr, command });
          return;
        }
        const error = new Error(
          `${command} exited with code ${code}\n${stdout}${stderr}`.trim()
        );
        reject(error);
      });
    };

    tryNext(0);
  });
}

async function serveFile(res, filePath) {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const data = await fsp.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
  }
}

async function startServer() {
  if (serverUrl) {
    return serverUrl;
  }

  const indexPath = getIndexHtmlPath();
  const dataPath = getGeneratedDataPath();
  const baseDir = path.dirname(indexPath);

  await fsp.mkdir(path.dirname(dataPath), { recursive: true });

  server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const requestPath = decodeURIComponent(requestUrl.pathname);

    if (requestPath === '/data.json') {
      await serveFile(res, dataPath);
      return;
    }

    const relativePath = requestPath === '/' ? 'index.html' : requestPath.slice(1);
    const normalizedPath = path.normalize(relativePath);
    const filePath = path.join(baseDir, normalizedPath);

    if (!filePath.startsWith(baseDir)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    await serveFile(res, filePath);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  serverUrl = `http://127.0.0.1:${address.port}`;
  return serverUrl;
}

async function refreshData() {
  const scriptPath = getPythonScriptPath();
  const outputPath = getGeneratedDataPath();
  await runPython(scriptPath, outputPath);

  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.webContents.loadURL(`${serverUrl}/`);
  }
}

function buildMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Refresh Data',
          accelerator: 'CmdOrCtrl+R',
          click: async () => {
            try {
              await refreshData();
            } catch (error) {
              await dialog.showErrorBox('Refresh failed', String(error.message || error));
            }
          }
        },
        { role: 'quit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1080,
    minHeight: 720,
    backgroundColor: '#1a1b26',
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
}

function renderFailure(error) {
  const message = String(error.message || error).replace(/[&<>"]/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]
  ));

  return `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8">
      <title>Claude Code Visualizer</title>
      <style>
        body {
          margin: 0;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          background: #1a1b26;
          color: #c0caf5;
          display: grid;
          place-items: center;
          min-height: 100vh;
          padding: 32px;
          box-sizing: border-box;
        }
        main {
          max-width: 840px;
          background: #16161e;
          border: 1px solid #292e42;
          border-radius: 16px;
          padding: 24px;
          box-shadow: 0 24px 80px rgba(0, 0, 0, 0.35);
        }
        h1 {
          color: #e8855a;
          font-size: 24px;
          margin: 0 0 16px;
        }
        p {
          line-height: 1.7;
          margin: 0 0 12px;
        }
        pre {
          margin: 16px 0 0;
          white-space: pre-wrap;
          word-break: break-word;
          background: #0f0f14;
          border-radius: 12px;
          padding: 16px;
          color: #9ece6a;
        }
      </style>
    </head>
    <body>
      <main>
        <h1>Could not generate visualization data</h1>
        <p>The app runs <code>process_data.py</code> against <code>~/.claude</code> on launch.</p>
        <p>Confirm that Python 3 is installed and Claude Code has local session history.</p>
        <pre>${message}</pre>
      </main>
    </body>
  </html>`;
}

async function bootstrap() {
  buildMenu();
  createWindow();

  try {
    serverUrl = await startServer();
    await refreshData();
  } catch (error) {
    await mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderFailure(error))}`);
    return;
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(bootstrap);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (server) {
    server.close();
    server = null;
    serverUrl = null;
  }
});

app.on('activate', async () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    await bootstrap();
  }
});
