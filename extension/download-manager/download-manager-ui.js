/**
 * Download Manager UI
 * 
 * Handles all DOM manipulation, styling, and visual aspects of the download manager.
 * This module is framework-agnostic and can work in any web environment.
 */

export class DownloadManagerUI {
  constructor(config = {}) {
    this.config = config;
    this.panel = null;
    this.elements = {}; // Cache for frequently accessed elements
    
  }

  /**
   * Create and initialize the download manager panel
   * @returns {HTMLElement} The created panel element
   */
  createPanel() {
    if (this.panel) return this.panel;

    const cssPrefix = this.config.integration?.cssPrefix || 'dm';
    const panelId = this.config.integration?.panelId || `${cssPrefix}-download-manager`;

    // Check if a panel with this ID already exists in the DOM
    const existingPanel = document.getElementById(panelId);
    if (existingPanel) {
      this.panel = existingPanel;
      // Cache elements and rebind events for the existing panel
      this.cacheElements();
      this.bindEvents();
      return this.panel;
    }

    this.panel = document.createElement('div');
    this.panel.id = panelId;
    
    this.panel.style.cssText = this.generatePanelStyles();
    this.panel.innerHTML = this.generatePanelHTML();

    // Append to configured parent
    const parent = document.querySelector(this.config.integration?.parentSelector || 'body');
    parent.appendChild(this.panel);

    // Cache important elements
    this.cacheElements();
    
    // Bind event handlers
    this.bindEvents();

    return this.panel;
  }

  /**
   * Generate CSS styles for the panel
   * @returns {string} CSS string
   */
  generatePanelStyles() {
    // Calculate responsive width (matching original logic EXACTLY)
    const isSmallScreen = typeof window !== 'undefined' && window.innerWidth < 500;
    const panelWidth = isSmallScreen ? Math.min(window.innerWidth - 40, 340) : 380;
    const maxHeight = typeof window !== 'undefined' ? Math.min(window.innerHeight - 80, 500) : 500;
    
    // EXACT copy of original panel styling
    return `
      position: fixed;
      top: 20px;
      right: 20px;
      width: ${panelWidth}px;
      max-height: ${maxHeight}px;
      background: #1b1b1b;
      border: 2px solid #007acc;
      border-radius: 8px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.5);
      z-index: 2147483647;
      isolation: isolate;
      pointer-events: auto;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif;
      font-size: 13px;
      color: #fff;
      overflow: hidden;
      transform: translateX(100%);
      opacity: 0;
      transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    `;
  }

  /**
   * Get position-specific CSS styles
   * @param {string} position - Panel position
   * @returns {string} Position CSS
   */
  getPositionStyles(position) {
    switch (position) {
      case 'right':
        return 'top: 20px; right: 20px;';
      case 'left':
        return 'top: 20px; left: 20px;';
      case 'top':
        return 'top: 20px; left: 50%; transform: translateX(-50%);';
      case 'bottom':
        return 'bottom: 20px; left: 50%; transform: translateX(-50%);';
      default:
        return 'top: 20px; right: 20px;';
    }
  }

  /**
   * Generate HTML content for the panel
   * @returns {string} HTML string
   */
  generatePanelHTML() {
    const cssPrefix = this.config.integration?.cssPrefix || 'dm';
    const labels = this.config.labels || {};
    const behavior = this.config.behavior || {};
    
    // Calculate responsive max height (matching original logic)
    const maxHeight = typeof window !== 'undefined' ? Math.min(window.innerHeight - 80, 500) : 500;
    
    return `
      <div id="${cssPrefix}-download-manager-header" style="
        background: linear-gradient(135deg, #333, #222);
        color: white;
        padding: 8px 12px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-weight: bold;
        cursor: pointer;
        user-select: none;
        border-bottom: 1px solid #444;
      ">
        <div id="${cssPrefix}-download-manager-title">Downloads (0 active)</div>
        <div style="display: flex; gap: 8px; align-items: center;">
          <button id="${cssPrefix}-download-manager-cancel-all" title="Cancel all active downloads" style="
            background: #d32f2f;
            border: none;
            color: white;
            padding: 4px 8px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 11px;
            transition: background 0.2s ease;
            display: none;
          " onmouseover="this.style.background='#b71c1c'" onmouseout="this.style.background='#d32f2f'">Cancel All</button>
          <button id="${cssPrefix}-download-manager-clear" title="Clear completed" style="
            background: #007acc;
            border: none;
            color: white;
            padding: 4px 8px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 11px;
            transition: background 0.2s ease;
          " onmouseover="this.style.background='#005a99'" onmouseout="this.style.background='#007acc'">Clear</button>
          <button id="${cssPrefix}-download-manager-collapse" title="Collapse" style="
            background: rgba(255,255,255,0.1);
            border: none;
            color: white;
            font-size: 16px;
            cursor: pointer;
            padding: 0;
            width: 20px;
            height: 20px;
            border-radius: 3px;
            transition: background 0.2s ease;
          " onmouseover="this.style.background='rgba(255,255,255,0.2)'" onmouseout="this.style.background='rgba(255,255,255,0.1)'">-</button>
        </div>
      </div>
      <div id="${cssPrefix}-download-manager-content" style="
        max-height: ${maxHeight - 50}px;
        overflow-y: auto;
        scrollbar-width: thin;
        scrollbar-color: #666 transparent;
        background: #1b1b1b;
      "></div>
      <style>
        #${cssPrefix}-download-manager-content::-webkit-scrollbar {
          width: 6px;
        }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-track {
          background: #1b1b1b;
        }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-thumb {
          background: #666;
          border-radius: 3px;
        }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-thumb:hover {
          background: #888;
        }
      </style>
    `;
  }

  /**
   * Generate internal styles for content elements
   * @returns {string} Style tag HTML - Empty since we use inline styles like original
   */
  generateContentStyles() {
    return '';
  }

  /**
   * Cache frequently accessed DOM elements
   */
  cacheElements() {
    const cssPrefix = this.config.integration?.cssPrefix || 'dm';
    
    this.elements = {
      header: this.panel.querySelector(`#${cssPrefix}-download-manager-header`),
      title: this.panel.querySelector(`#${cssPrefix}-download-manager-title`),
      content: this.panel.querySelector(`#${cssPrefix}-download-manager-content`),
      downloadsList: this.panel.querySelector(`#${cssPrefix}-download-manager-content`), // Content is the downloads list
      collapseBtn: this.panel.querySelector(`#${cssPrefix}-download-manager-collapse`),
      clearBtn: this.panel.querySelector(`#${cssPrefix}-download-manager-clear`),
      cancelAllBtn: this.panel.querySelector(`#${cssPrefix}-download-manager-cancel-all`),
    };
  }

  /**
   * Bind event handlers to UI elements
   */
  bindEvents() {

    // Header click to toggle collapse (do not hide the panel)
    if (this.elements.header) {
      this.elements.header.addEventListener('click', (e) => {
        // Don't toggle if clicking on buttons
        if (e.target.tagName !== 'BUTTON') {
          this.toggleCollapsed();
        }
      });
    } else {
      console.error('Header not found!');
    }

    // Collapse button (toggles content only)
    if (this.elements.collapseBtn) {
      this.elements.collapseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleCollapsed();
      });
    } else {
      console.error('Collapse button not found!');
    }

    // Clear completed button
    const cssPrefix = this.config.integration?.cssPrefix || 'dm';
    const expectedClearId = `${cssPrefix}-download-manager-clear`;
    const expectedCancelAllId = `${cssPrefix}-download-manager-cancel-all`;
    
    if (this.elements.clearBtn) {
      this.elements.clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.emit('clearCompleted');
      });
    } else {
      console.error('Clear button not found!');
      console.error('Tried selector:', `#${expectedClearId}`);
      const actualElement = document.querySelector(`#${expectedClearId}`);
      console.error('Element exists in DOM:', !!actualElement);
    }

    // Cancel all button
    if (this.elements.cancelAllBtn) {
      this.elements.cancelAllBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.emit('cancelAll');
      });
    } else {
      console.error('Cancel all button not found!');
      console.error('Tried selector:', `#${expectedCancelAllId}`);
      const actualElement = document.querySelector(`#${expectedCancelAllId}`);
      console.error('Element exists in DOM:', !!actualElement);
    }

    // Add event delegation for dynamically created buttons
    if (this.elements.content) {
      this.elements.content.addEventListener('click', (e) => {
        const target = e.target;
        
        // Handle cancel download button
        if (target.classList.contains('cancel-download-btn')) {
          const downloadId = target.getAttribute('data-download-id');
          e.stopPropagation();
          this.emit('cancelDownload', downloadId);
        }
        
        // Handle remove download button  
        if (target.classList.contains('remove-download-btn')) {
          const downloadId = target.getAttribute('data-download-id');
          e.stopPropagation();
          e.preventDefault();
          this.emit('removeDownload', downloadId);
        }
      });
    } else {
      console.error('Content element not found for event delegation!');
    }
    
  }

  /**
   * Show the download manager panel (make container visible)
   */
  showPanel() {
    if (!this.panel) this.createPanel();
    
    const position = this.config.ui?.position || 'right';
    this.panel.style.transform = 'translateX(0)';
    this.panel.style.opacity = '1';
    
    this.emit('panelShown');
  }

  /**
   * Hide the download manager panel
   */
  hidePanel() {
    if (!this.panel) return;
    
    const position = this.config.ui?.position || 'right';
    const transform = position === 'right' ? 'translateX(100%)' : 
                     position === 'left' ? 'translateX(-100%)' : 
                     'translateY(-100%)';
    
    this.panel.style.transform = transform;
    this.panel.style.opacity = '0';
    
    this.emit('panelHidden');
  }

  /**
   * Toggle collapsed state (content only)
   */
  toggleCollapsed() {
    const collapsed = !this._isCollapsed;
    this.setCollapsed(collapsed);
    this.emit('collapseToggled', collapsed);
    return collapsed;
  }

  /**
   * Apply collapsed/expanded UI (header stays, content hides)
   */
  setCollapsed(collapsed) {
    this._isCollapsed = !!collapsed;
    if (!this.elements.content) return;

    if (this._isCollapsed) {
      // Hide downloads list, keep header visible
      this.elements.content.style.display = 'none';
    } else {
      this.elements.content.style.display = 'block';
    }

    // Update collapse button icon/title
    if (this.elements.collapseBtn) {
      this.elements.collapseBtn.textContent = this._isCollapsed ? '+' : '-';
      this.elements.collapseBtn.title = this._isCollapsed ? 'Expand' : 'Collapse';
    }
  }

  /**
   * Update the panel header with current stats
   * @param {Object} stats - Download statistics
   */
  updateHeader(stats) {
    if (!this.elements.title) return;

    const labels = this.config.labels || {};
    const title = labels.title || 'Downloads';
    const statusText = stats.active > 0 
      ? (labels.activeDownloads || '({count} active)').replace('{count}', stats.active)
      : (labels.noActiveDownloads || '(0 active)');

    this.elements.title.textContent = `${title} ${statusText}`;

    // Update collapse button icon according to current collapsed state
    if (this.elements.collapseBtn) {
      this.elements.collapseBtn.textContent = this._isCollapsed ? '+' : '-';
      this.elements.collapseBtn.title = this._isCollapsed ? 'Expand' : 'Collapse';
    }

    // Show/hide action buttons based on state
    if (this.elements.clearBtn) {
      const hasClearable = (stats.completed > 0) || (stats.cancelled > 0) || (stats.failed > 0);
      this.elements.clearBtn.style.display = hasClearable ? 'block' : 'none';
    }

    if (this.elements.cancelAllBtn) {
      this.elements.cancelAllBtn.style.display = stats.active > 0 ? 'block' : 'none';
    }
  }

  /**
   * Create or update a download item in the UI
   * @param {string} downloadId - Download identifier
   * @param {Object} downloadInfo - Download information
   */
  updateDownloadItem(downloadId, downloadInfo) {
    if (!this.elements.downloadsList) return;

    // Use exact original logic
    let item = document.getElementById(`download-item-${downloadId}`);
    const isNewItem = !item;

    if (!item) {
      item = document.createElement('div');
      item.id = `download-item-${downloadId}`;
      item.style.cssText = `
        padding: 8px 12px;
        border-bottom: 1px solid #333;
        background: #1b1b1b;
        transition: all 0.3s ease;
        opacity: 0;
        transform: translateY(-10px);
      `;
      this.elements.downloadsList.appendChild(item);

      // Build static skeleton (prevents flicker by avoiding innerHTML replacement)
      this.buildDownloadItemSkeleton(item, downloadId);

      // Animate in
      requestAnimationFrame(() => {
        item.style.opacity = '1';
        item.style.transform = 'translateY(0)';
      });
    }

    // In-place update to avoid flicker
    this.updateDownloadItemInPlace(item, downloadInfo);
  }

  // createDownloadItem method removed - using exact original logic instead

  /**
   * Populate download item with current data using EXACT original structure
   * @param {HTMLElement} item - Download item element
   * @param {Object} downloadInfo - Download information
   */
  populateDownloadItem(item, downloadInfo) {
    const progressPercent = Math.round(downloadInfo.progress || 0);
    const isCompleted = progressPercent >= 100 || downloadInfo.isCompleted;
    const isCancelled = downloadInfo.isCancelled || 
                        downloadInfo.status?.toLowerCase().includes('cancelled') || 
                        downloadInfo.status?.toLowerCase().includes('canceled');
    const isFailed = downloadInfo.status?.toLowerCase().includes('failed') || 
                     downloadInfo.status?.toLowerCase().includes('error') || 
                     downloadInfo.status?.toLowerCase().includes('interrupted');
    
    // Show remove button for completed, cancelled, or failed downloads
    const shouldShowRemoveButton = isCompleted || isCancelled || isFailed;
    
    const filename = downloadInfo.filename || 'Unknown';
    const downloaded = downloadInfo.downloaded || 0;
    const total = downloadInfo.total || 0;
    const status = downloadInfo.status || 'Downloading...';
    
    // Format bytes like the original
    const formatBytes = (bytes) => {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };
    
    const downloadedFormatted = formatBytes(downloaded);
    const totalFormatted = total > 0 ? formatBytes(total) : 'Unknown';
    const isSegmentDownload = downloaded === 0 && total === 0;
    
    // Use EXACT original HTML structure
    item.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 6px;">
        <div style="flex: 1; min-width: 0;">
          <div style="font-weight: 500; color: ${shouldShowRemoveButton ? (isFailed ? '#f44336' : isCompleted ? '#4caf50' : '#ff9800') : '#fff'}; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
            ${isFailed ? '[FAILED]' : isCompleted ? '[DONE]' : isCancelled ? '[CANCELLED]' : '[VIDEO]'} ${filename}
          </div>
        </div>
${shouldShowRemoveButton ? 
          `<button data-download-id="${item.id.replace('download-item-', '')}" class="remove-download-btn"
                   style="background: none; border: none; color: #ccc; font-size: 14px; cursor: pointer; padding: 2px 4px; border-radius: 2px; margin-left: 8px; flex-shrink: 0; transition: all 0.2s ease;"
                   onmouseover="this.style.background='#333'; this.style.color='#fff'" 
                   onmouseout="this.style.background='none'; this.style.color='#ccc'"
                   title="Remove from list">x</button>` :
          `<button data-download-id="${item.id.replace('download-item-', '')}" class="cancel-download-btn"
                   style="background: #d32f2f; border: none; color: #fff; font-size: 10px; cursor: pointer; padding: 2px 6px; border-radius: 3px; margin-left: 8px; flex-shrink: 0; transition: all 0.2s ease; font-weight: 500;"
                   onmouseover="this.style.background='#b71c1c'" 
                   onmouseout="this.style.background='#d32f2f'"
                   title="Cancel active download">STOP</button>`
        }
      </div>
      
      <div style="margin-bottom: 6px;">
        <div style="background: #333; border-radius: 10px; height: 4px; overflow: hidden;">
          <div style="background: ${isFailed ? '#f44336' : isCancelled ? '#ff9800' : isCompleted ? '#4caf50' : '#007acc'}; height: 100%; width: ${progressPercent}%; transition: all 0.3s ease;"></div>
        </div>
      </div>
      
      <div style="display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: #ccc;">
        <span>${progressPercent}%</span>
        <span style="text-align: right; flex: 1; margin-left: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
          ${isSegmentDownload ? status : `${downloadedFormatted}${total > 0 ? ` / ${totalFormatted}` : ''}`}
        </span>
      </div>
    `;
  }

  /**
   * Build the static DOM skeleton for a download item
   */
  buildDownloadItemSkeleton(item, downloadId) {
    // Header row
    const header = document.createElement('div');
    header.style.cssText = 'display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 6px;';

    const left = document.createElement('div');
    left.style.cssText = 'flex: 1; min-width: 0;';

    const title = document.createElement('div');
    title.dataset.role = 'title';
    title.style.cssText = 'font-weight: 500; color: #fff; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
    left.appendChild(title);

    const actionBtn = document.createElement('button');
    actionBtn.dataset.role = 'action';
    actionBtn.setAttribute('data-download-id', downloadId);
    actionBtn.className = 'cancel-download-btn';
    actionBtn.textContent = 'STOP';
    actionBtn.style.cssText = 'background: #d32f2f; border: none; color: #fff; font-size: 10px; cursor: pointer; padding: 2px 6px; border-radius: 3px; margin-left: 8px; flex-shrink: 0; transition: all 0.2s ease; font-weight: 500;';
    actionBtn.onmouseover = function () { this.style.background = '#b71c1c'; };
    actionBtn.onmouseout = function () { this.style.background = '#d32f2f'; };

    header.appendChild(left);
    header.appendChild(actionBtn);

    // Progress bar
    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin-bottom: 6px;';
    const progressTrack = document.createElement('div');
    progressTrack.style.cssText = 'background: #333; border-radius: 10px; height: 4px; overflow: hidden;';
    const progressFill = document.createElement('div');
    progressFill.dataset.role = 'progress-fill';
    progressFill.style.cssText = 'background: #007acc; height: 100%; width: 0%; transition: all 0.3s ease;';
    progressTrack.appendChild(progressFill);
    progressWrap.appendChild(progressTrack);

    // Info row
    const infoRow = document.createElement('div');
    infoRow.style.cssText = 'display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: #ccc;';
    const percentSpan = document.createElement('span');
    percentSpan.dataset.role = 'percent';
    percentSpan.textContent = '0%';
    const detailsSpan = document.createElement('span');
    detailsSpan.dataset.role = 'details';
    detailsSpan.style.cssText = 'text-align: right; flex: 1; margin-left: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
    detailsSpan.textContent = 'Starting...';
    infoRow.appendChild(percentSpan);
    infoRow.appendChild(detailsSpan);

    // Assemble
    item.appendChild(header);
    item.appendChild(progressWrap);
    item.appendChild(infoRow);
  }

  /**
   * Update item UI in place (no innerHTML), to avoid flicker
   */
  updateDownloadItemInPlace(item, downloadInfo) {
    const progressPercent = Math.round(downloadInfo.progress || 0);
    const isCompleted = progressPercent >= 100 || downloadInfo.isCompleted;
    const isCancelled = downloadInfo.isCancelled ||
                        (downloadInfo.status?.toLowerCase?.().includes('cancelled') || downloadInfo.status?.toLowerCase?.().includes('canceled'));
    const isFailed = downloadInfo.status?.toLowerCase?.().includes('failed') ||
                     downloadInfo.status?.toLowerCase?.().includes('error') ||
                     downloadInfo.status?.toLowerCase?.().includes('interrupted');
    const shouldShowRemoveButton = isCompleted || isCancelled || isFailed;
    const filename = downloadInfo.filename || 'Unknown';
    const downloaded = downloadInfo.downloaded || 0;
    const total = downloadInfo.total || 0;
    const status = downloadInfo.status || 'Downloading...';

    const formatBytes = (bytes) => {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };
    const downloadedFormatted = formatBytes(downloaded);
    const totalFormatted = total > 0 ? formatBytes(total) : 'Unknown';
    const isSegmentDownload = downloaded === 0 && total === 0;

    // Get skeleton parts
    const titleEl = item.querySelector('[data-role="title"]');
    const actionBtn = item.querySelector('[data-role="action"]');
    const fillEl = item.querySelector('[data-role="progress-fill"]');
    const percentEl = item.querySelector('[data-role="percent"]');
    const detailsEl = item.querySelector('[data-role="details"]');

    // Update title text and color
    if (titleEl) {
      titleEl.style.color = shouldShowRemoveButton ? (isFailed ? '#f44336' : isCompleted ? '#4caf50' : '#ff9800') : '#fff';
      const prefix = isFailed ? '[FAILED]' : isCompleted ? '[DONE]' : isCancelled ? '[CANCELLED]' : '[VIDEO]';
      titleEl.textContent = `${prefix} ${filename}`;
    }

    // Update action button (toggle cancel/remove)
    if (actionBtn) {
      actionBtn.setAttribute('data-download-id', item.id.replace('download-item-', ''));
      if (shouldShowRemoveButton) {
        // Switch to remove button
        actionBtn.className = 'remove-download-btn';
        actionBtn.textContent = 'x';
        actionBtn.title = 'Remove from list';
        actionBtn.style.background = 'none';
        actionBtn.style.color = '#ccc';
        actionBtn.style.fontSize = '14px';
        actionBtn.onmouseover = function () { this.style.background = '#333'; this.style.color = '#fff'; };
        actionBtn.onmouseout = function () { this.style.background = 'none'; this.style.color = '#ccc'; };
      } else {
        // Switch to cancel button
        actionBtn.className = 'cancel-download-btn';
        actionBtn.textContent = 'STOP';
        actionBtn.title = 'Cancel active download';
        actionBtn.style.background = '#d32f2f';
        actionBtn.style.color = '#fff';
        actionBtn.style.fontSize = '10px';
        actionBtn.onmouseover = function () { this.style.background = '#b71c1c'; };
        actionBtn.onmouseout = function () { this.style.background = '#d32f2f'; };
      }
    }

    // Update progress bar
    if (fillEl) {
      fillEl.style.width = `${progressPercent}%`;
      fillEl.style.background = isFailed ? '#f44336' : isCancelled ? '#ff9800' : isCompleted ? '#4caf50' : '#007acc';
    }

    // Update texts
    if (percentEl) percentEl.textContent = `${progressPercent}%`;
    if (detailsEl) {
      detailsEl.textContent = isSegmentDownload ? status : `${downloadedFormatted}${total > 0 ? ` / ${totalFormatted}` : ''}`;
    }
  }

  /**
   * Remove a download item from the UI
   * @param {string} downloadId - Download identifier
   */
  removeDownloadItem(downloadId) {
    if (!this.elements.downloadsList) return;

    
    // Check if this downloadId is already being processed to prevent double removal
    if (!this.removalInProgress) {
      this.removalInProgress = new Set();
    }
    
    if (this.removalInProgress.has(downloadId)) {
      return;
    }
    
    this.removalInProgress.add(downloadId);
    
    try {
      // Find the actual download card by its ID, not by the button's data attribute
      const item = this.elements.downloadsList.querySelector(`#download-item-${downloadId}`);
      if (item) {
        item.remove();
      } else {
      }
    } finally {
      // Clean up the tracking after a short delay to allow for any pending operations
      setTimeout(() => {
        this.removalInProgress.delete(downloadId);
      }, 100);
    }
  }

  /**
   * Truncate filename for display
   * @param {string} filename - Original filename
   * @returns {string} Truncated filename
   */
  truncateFilename(filename, maxLength = 35) {
    if (!filename || filename.length <= maxLength) return filename;
    
    const extension = filename.substring(filename.lastIndexOf('.'));
    const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.'));
    const truncatedName = nameWithoutExt.substring(0, maxLength - extension.length - 3) + '...';
    
    return truncatedName + extension;
  }

  /**
   * Event system for UI interactions
   */
  on(event, callback) {
    if (!this._listeners) this._listeners = new Map();
    
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event).add(callback);
  }

  emit(event, ...args) {
    if (!this._listeners) return;
    
    const eventListeners = this._listeners.get(event);
    if (eventListeners) {
      eventListeners.forEach(callback => {
        try {
          callback(...args);
        } catch (error) {
          console.error(`Error in UI event listener for ${event}:`, error);
        }
      });
    }
  }

  /**
   * Clean up resources and remove panel
   */
  destroy() {
    if (this.panel) {
      this.panel.remove();
      this.panel = null;
    }
    
    this.elements = {};
    if (this._listeners) this._listeners.clear();
    
  }
}
