const puppeteer = require('puppeteer');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const http = require('http');
const url = require('url');

const TARGET_URL = 'https://www.marinetraffic.com/en/ais/home/centerx:56.4/centery:26.6/zoom:8';
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');
const THUMBNAIL_DIR = path.join(__dirname, 'thumbnails');
const INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const PORT = 4710;
const VIDEO_FPS = 12;
const FRAME_DURATION_MS = 1000 / VIDEO_FPS;

if (!fs.existsSync(SCREENSHOT_DIR)) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

if (!fs.existsSync(THUMBNAIL_DIR)) {
  fs.mkdirSync(THUMBNAIL_DIR, { recursive: true });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function listThumbnailFiles() {
  return fs.readdirSync(THUMBNAIL_DIR)
    .filter(file => /\.(png|jpg|jpeg)$/i.test(file))
    .sort();
}

function getThumbnailPath(file) {
  return path.join(THUMBNAIL_DIR, file);
}

async function takeScreenshot() {
  console.log(`[${new Date().toISOString()}] Starting screenshot...`);

  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });

    await page.setUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setExtraHTTPHeaders({
      'accept-language': 'en-US,en;q=0.9'
    });
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const response = await page.goto(TARGET_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });

    if (!response || !response.ok()) {
      throw new Error(`Navigation failed with status ${response ? response.status() : 'no response'}`);
    }

    await sleep(3000);

    const agreeClicked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const agreeButton = buttons.find(button => {
        const text = (button.textContent || '').trim().toUpperCase();
        return text === 'AGREE' || text.includes('AGREE');
      });

      if (agreeButton) {
        agreeButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        agreeButton.click();
        return true;
      }

      return false;
    });

    if (agreeClicked) {
      await sleep(3000);
    }

    const screenshotName = `marinetraffic-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    const screenshotPath = path.join(SCREENSHOT_DIR, screenshotName);

    await sleep(12000);

    await page.screenshot({
      path: screenshotPath,
      fullPage: false
    });

    const thumbnailPath = path.join(THUMBNAIL_DIR, screenshotName);
    await sharp(screenshotPath)
      .resize({ width: 480 })
      .toFile(thumbnailPath);

    const bodyText = await page.evaluate(() => document.body.innerText || '');
    if (/blocked/i.test(bodyText)) {
      throw new Error('Page appears to be blocked in the automated browser session');
    }

    console.log(`[${new Date().toISOString()}] Screenshot saved: ${screenshotName}`);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error:`, error.message);
  } finally {
    await browser.close();
  }
}

function sendFrame(res, filePath, isLastFrame) {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'X-Frame-Last': isLastFrame ? '1' : '0'
  });
  fs.createReadStream(filePath).pipe(res);
}

function createVideoLikeServer() {
  const server = http.createServer((req, res) => {
    const parsed = url.parse(req.url, true);

    if (parsed.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, thumbnails: listThumbnailFiles().length }));
      return;
    }

    if (parsed.pathname === '/frames') {
      const files = listThumbnailFiles();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files }));
      return;
    }

    if (parsed.pathname === '/video') {
      const files = listThumbnailFiles();
      if (files.length === 0) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('No thumbnails available yet');
        return;
      }

      const index = Math.abs(parseInt(parsed.query.i || '0', 10)) % files.length;
      const filePath = getThumbnailPath(files[index]);
      sendFrame(res, filePath, index === files.length - 1);
      return;
    }

    if (parsed.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MarineTraffic Thumbnail Loop</title>
  <style>
    html, body { margin: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
    img { width: 100vw; height: 100vh; object-fit: contain; display: block; }
    .hud { position: fixed; left: 12px; top: 12px; color: #fff; background: rgba(0,0,0,0.5); padding: 8px 10px; font: 14px/1.4 sans-serif; border-radius: 6px; }
  </style>
</head>
<body>
  <img id="frame" alt="thumbnail loop" />
  <div class="hud" id="hud">Loading...</div>
  <script>
    const fps = ${VIDEO_FPS};
    let i = 0;
    const img = document.getElementById('frame');
    const hud = document.getElementById('hud');

    async function tick() {
      try {
        const meta = await fetch('/frames', { cache: 'no-store' }).then(r => r.json());
        const files = meta.files || [];
        if (!files.length) {
          hud.textContent = 'Waiting for thumbnails...';
          return;
        }
        i = i % files.length;
        img.src = '/video?i=' + i + '&t=' + Date.now();
        hud.textContent = 'Frames: ' + files.length + ' | Showing: ' + files[i];
        i += 1;
      } catch (err) {
        hud.textContent = 'Error loading frames';
      }
    }

    tick();
    setInterval(tick, ${Math.max(1000 / VIDEO_FPS, 250)});
  </script>
</body>
</html>`);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(PORT, () => {
    console.log(`Web service listening on http://localhost:${PORT}`);
    console.log(`Thumbnail loop available at http://localhost:${PORT}/`);
  });
}

async function main() {
  console.log('MarineTraffic Screenshot Monitor');
  console.log('================================');
  console.log(`Target URL: ${TARGET_URL}`);
  console.log(`Screenshot directory: ${SCREENSHOT_DIR}`);
  console.log(`Thumbnail directory: ${THUMBNAIL_DIR}`);
  console.log(`Interval: 5 minutes`);
  console.log(`Web service port: ${PORT}`);
  console.log('');

  await takeScreenshot();
  setInterval(takeScreenshot, INTERVAL_MS);
  createVideoLikeServer();

  console.log('Running... Press Ctrl+C to stop.');
}

main().catch(console.error);
