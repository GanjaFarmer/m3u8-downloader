const params = new URLSearchParams(location.search);
const token = params.get('token');

async function triggerDownload(arrayBuffer, mimeType, filename) {
  const blob = new Blob([arrayBuffer], { type: mimeType || 'application/octet-stream' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    if (chrome?.downloads?.download) {
      await chrome.downloads.download({ url: objectUrl, filename: filename || 'video.mp4', saveAs: true });
    } else {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename || 'video.mp4';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  } finally {
    setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }, 120000);
    setTimeout(() => { try { window.close(); } catch (_) {} }, 500);
  }
}

async function init() {
  if (!token) {
    console.error('Missing download token');
    setTimeout(() => { try { window.close(); } catch (_) {} }, 500);
    return;
  }

  chrome.runtime.sendMessage({ type: 'DOWNLOAD_HELPER_REQUEST', token }, (response) => {
    if (chrome.runtime.lastError) {
      console.error('Download helper request failed', chrome.runtime.lastError.message);
      setTimeout(() => { try { window.close(); } catch (_) {} }, 1000);
      return;
    }
    if (!response || !response.success) {
      console.error('Download helper request failed', response?.error);
      setTimeout(() => { try { window.close(); } catch (_) {} }, 1000);
      return;
    }
    triggerDownload(response.arrayBuffer, response.mimeType, response.filename);
  });
}

init().catch((err) => {
  console.error('Download helper error', err);
  setTimeout(() => { try { window.close(); } catch (_) {} }, 1000);
});
