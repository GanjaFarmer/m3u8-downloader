/**
 * Download Manager
 * 
 * Main class that orchestrates the download manager functionality.
 * Provides a clean, reusable API while maintaining 100% compatibility with existing code.
 */

import { DownloadManagerState } from './download-manager-state.js';
import { DownloadManagerUI } from './download-manager-ui.js';
import { createConfig, DEFAULT_CONFIG } from './download-manager-config.js';

export class DownloadManager {
  constructor(customConfig = {}, preset = null) {
    // Create merged configuration
    this.config = createConfig(customConfig, preset);
    
    // Initialize components
    this.state = new DownloadManagerState(this.config);
    this.ui = new DownloadManagerUI(this.config);
    // Track which downloads have already triggered a one-time auto-expand
    this._expandedFor = new Set();
    
    // Bind state changes to UI updates
    this.bindStateToUI();
    
    // Initialize UI event handlers
    this.bindUIEvents();
    
  }

  /**
   * Initialize the download manager and create UI
   */
  initialize() {
    this.ui.createPanel();
    this.updateUI();
    
    // Auto-show only if there are active downloads
    if (this.config.behavior.autoShowOnDownload && this.state.getStats().hasActive) {
      this.show();
    }
    
  }

  /**
   * Show the download manager panel
   */
  show() {
    this.ui.showPanel();
    if (typeof this.state.setHidden === 'function') this.state.setHidden(false);
    // Respect user's last collapsed state; do not force-expand on show
    
    // Call callback if configured
    if (this.config.callbacks?.onPanelShow) {
      this.config.callbacks.onPanelShow();
    }
  }

  /**
   * Hide the download manager panel
   */
  hide() {
    this.ui.hidePanel();
    if (typeof this.state.setHidden === 'function') this.state.setHidden(true);
    
    // Call callback if configured
    if (this.config.callbacks?.onPanelHide) {
      this.config.callbacks.onPanelHide();
    }
  }

  /**
   * Toggle download manager visibility
   * @returns {boolean} New visible state
   */
  toggle() {
    const wasVisible = !this.state.isHidden;
    
    if (wasVisible) {
      this.hide();
    } else {
      this.show();
    }
    
    return !wasVisible;
  }

  /**
   * Show download progress (main API method for compatibility)
   * @param {string} downloadId - Unique download identifier
   * @param {string} filename - File name
   * @param {number} downloaded - Downloaded bytes
   * @param {number} total - Total bytes
   * @param {number} progress - Progress percentage (0-100)
   * @param {string} status - Status message
   */
  async showDownloadProgress(downloadId, filename, downloaded = 0, total = 0, progress = 0, status = "Downloading...") {
    // Normalize status and determine intent first
    const statusStr = (status || '').toLowerCase();
    const isCancelledStatus = statusStr.includes('cancelled') || statusStr.includes('canceled');
    const isFailedStatus = statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted');
    const isFinalComplete = this.state.shouldAutoComplete(statusStr, progress);

    // Check if download exists in our state
    const existingDownload = this.state.getDownload(downloadId);

    // If this is a pure final/cancel/error update and we don't have the item locally, ignore silently
    if (!existingDownload && (isFinalComplete || isCancelledStatus || isFailedStatus)) {
      return;
    }

    // Only auto-show for active, in-progress updates
    if (!isFinalComplete && !isCancelledStatus && !isFailedStatus) {
      const panelInvisible = (!this.ui.panel || this.ui.panel.style.opacity === '0' || this.state.isHidden === true);
      if (panelInvisible && this.config.behavior.autoShowOnDownload) {
        this.show();
      }

      // One-time expansion per download start in this tab
      // Covers cases where the item was hydrated from storage before we saw it
      try {
        if (downloadId && !this._expandedFor.has(downloadId)) {
          this._expandedFor.add(downloadId);
          await this.state.setCollapsed(false);
          this.ui.setCollapsed(false);
        }
      } catch (_) {}
    }
    
    // If cancelled, update and exit
    if (isCancelledStatus) {
      if (existingDownload) {
        await this.state.updateDownload(downloadId, { isCancelled: true, status: this.config.labels?.cancelled || 'Cancelled' });
      }
      this.updateUI();
      return;
    }

    if (existingDownload) {
      // Update existing download
      await this.state.updateDownload(downloadId, {
        filename,
        downloaded,
        total,
        progress,
        status,
        speed: this.calculateSpeed(downloadId, downloaded)
      });
    } else {
      const autoComplete = isFinalComplete;
      if (autoComplete && this.state.wasRecentlyCompleted(downloadId)) {
        this.updateUI();
        return;
      }

      // Before adding a new download, clean up any completed/cancelled/failed items
      try {
        await this.clearCompletedDownloads();
      } catch {}

      // Add new download
      await this.state.addDownload(downloadId, {
        filename,
        downloaded,
        total,
        progress,
        status,
        speed: this.calculateSpeed(downloadId, downloaded)
      });
      // Ensure content is expanded when a new download starts (first local add)
      try {
        if (downloadId && !this._expandedFor.has(downloadId)) {
          this._expandedFor.add(downloadId);
        }
        await this.state.setCollapsed(false);
        this.ui.setCollapsed(false);
      } catch {}
      // Do not auto-expand content on new downloads; respect user collapse state
      
      // Call callback if configured
      if (!autoComplete && this.config.callbacks?.onDownloadStart) {
        this.config.callbacks.onDownloadStart(downloadId, filename);
      }
    }

    this.updateUI();
  }

  /**
   * Hide download progress for a specific download
   * @param {string} downloadId - Download identifier
   */
  hideDownloadProgress(downloadId) {
    
    const downloadInfo = this.state.getDownload(downloadId);
    if (downloadInfo) {
      this.state.removeDownload(downloadId);
      this.ui.removeDownloadItem(downloadId);
      this.updateUI();
    }
  }

  /**
   * Remove a download item
   * @param {string} downloadId - Download identifier
   */
  removeDownloadItem(downloadId) {
    
    // Remove from state
    const removed = this.state.removeDownload(downloadId);
    
    // Remove from UI
    this.ui.removeDownloadItem(downloadId);
    
    // Update UI to reflect changes
    this.updateUI();
  }

  /**
   * Cancel a specific download
   * @param {string} downloadId - Download identifier
   */
  async cancelDownload(downloadId) {
    
    const downloadInfo = this.state.getDownload(downloadId);
    if (!downloadInfo || downloadInfo.isCompleted || downloadInfo.isCancelled) {
      return false;
    }

    // Update state to cancelled
    this.state.updateDownload(downloadId, {
      isCancelled: true,
      status: this.config.labels?.cancelled || 'Cancelled'
    });

    // Try to cancel via Chrome runtime if available
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime) {
        const response = await chrome.runtime.sendMessage({
          action: 'cancelDownload',
          downloadId: downloadId
        });
      }
    } catch (error) {
    }

    // Call callback if configured
    if (this.config.callbacks?.onDownloadCancelled) {
      this.config.callbacks.onDownloadCancelled(downloadId);
    }

    this.updateUI();
    return true;
  }

  /**
   * Cancel all active downloads
   */
  async cancelAllDownloads() {
    
    const activeDownloads = this.state.getActiveDownloads();
    const cancelPromises = activeDownloads.map(([id]) => this.cancelDownload(id));
    
    await Promise.all(cancelPromises);
    this.updateUI();
  }

  /**
   * Clear all completed downloads
   */
  async clearCompletedDownloads() {
    
    const removedIds = await this.state.clearCompletedDownloads();
    
    // Remove from UI
    removedIds.forEach(id => this.ui.removeDownloadItem(id));
    
    this.updateUI();
    return removedIds;
  }

  /**
   * Get download statistics
   * @returns {Object} Statistics object
   */
  getStats() {
    return this.state.getStats();
  }

  /**
   * Get all downloads
   * @returns {Map} All downloads
   */
  getAllDownloads() {
    return this.state.getAllDownloads();
  }

  /**
   * Get download by ID
   * @param {string} downloadId - Download identifier
   * @returns {Object|null} Download info or null
   */
  getDownload(downloadId) {
    return this.state.getDownload(downloadId);
  }

  /**
   * Sync downloads from external source (for cross-tab compatibility)
   * @param {Array} downloads - Array of download objects
   */
  syncDownloads(downloads) {
    
    downloads.forEach(download => {
      this.showDownloadProgress(
        download.id,
        download.title || download.filename,
        0, // downloaded bytes (not applicable)
        0, // total bytes (not applicable)
        download.percentage || download.progress,
        download.status
      );
    });
  }

  /**
   * Calculate download speed for display
   * @param {string} downloadId - Download identifier
   * @param {number} downloaded - Downloaded bytes
   * @returns {string} Speed string
   */
  calculateSpeed(downloadId, downloaded) {
    const download = this.state.getDownload(downloadId);
    if (!download || !download.lastUpdate || !download.downloaded) {
      return '';
    }

    const timeDiff = (Date.now() - download.lastUpdate) / 1000; // seconds
    const bytesDiff = downloaded - download.downloaded;
    
    if (timeDiff > 0 && bytesDiff > 0) {
      const bytesPerSecond = bytesDiff / timeDiff;
      return this.formatSpeed(bytesPerSecond);
    }
    
    return '';
  }

  /**
   * Format speed for display
   * @param {number} bytesPerSecond - Bytes per second
   * @returns {string} Formatted speed string
   */
  formatSpeed(bytesPerSecond) {
    if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
    if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
    if (bytesPerSecond < 1024 * 1024 * 1024) return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
    return `${(bytesPerSecond / (1024 * 1024 * 1024)).toFixed(1)} GB/s`;
  }

  /**
   * Bind state changes to UI updates
   */
  bindStateToUI() {
    // Update UI when downloads change
    this.state.on('downloadAdded', async (downloadId, downloadInfo) => {
      // Ensure panel is visible and expanded whenever a new download appears
      try {
        if (this.config.behavior.autoShowOnDownload) this.show();
        await this.state.setCollapsed(false);
        this.ui.setCollapsed(false);
      } catch (_) {}

      this.ui.updateDownloadItem(downloadId, downloadInfo);
      this.updateUI();
      
      // Call progress callback if configured
      if (this.config.callbacks?.onDownloadProgress) {
        this.config.callbacks.onDownloadProgress(downloadId, downloadInfo.progress);
      }
    });

    this.state.on('downloadUpdated', (downloadId, downloadInfo) => {
      this.ui.updateDownloadItem(downloadId, downloadInfo);
      this.updateUI();

      // Auto-remove failed items after a short delay
      try {
        const statusLower = (downloadInfo.status || '').toLowerCase();
        const isFailed = statusLower.includes('failed') || statusLower.includes('error') || statusLower.includes('interrupted');
        if (isFailed) {
          if (!this._failedRemovalScheduled) this._failedRemovalScheduled = new Set();
          if (!this._failedRemovalScheduled.has(downloadId)) {
            this._failedRemovalScheduled.add(downloadId);
            setTimeout(async () => {
              await this.removeDownloadItem(downloadId);
              this._failedRemovalScheduled.delete(downloadId);
            }, 2000); // let user see the failure briefly
          }
        }
      } catch {}
      
      // Call progress callback if configured
      if (this.config.callbacks?.onDownloadProgress) {
        this.config.callbacks.onDownloadProgress(downloadId, downloadInfo.progress);
      }
    });

    this.state.on('downloadCompleted', (downloadId, downloadInfo) => {
      this.ui.updateDownloadItem(downloadId, downloadInfo);
      this.updateUI();
      
      // Auto-remove completed download after a short delay to let user see completion
      const lingerMs = (this.config?.behavior?.lingerAfterCompleteMs ?? 2000);
      setTimeout(async () => {
        console.log(`Auto-removing completed download: ${downloadId}`);
        await this.removeDownloadItem(downloadId);
      }, lingerMs); // brief delay to show completion status
      
      // Start auto-collapse timer if no more active downloads
      const stats = this.state.getStats();
      if (!stats.hasActive) {
        this.state.startAutoCollapseTimer();
      }
      
      // Call completion callback if configured
      if (this.config.callbacks?.onDownloadComplete) {
        this.config.callbacks.onDownloadComplete(downloadId, downloadInfo.filename);
      }
    });

    this.state.on('downloadCancelled', (downloadId, downloadInfo) => {
      this.ui.updateDownloadItem(downloadId, downloadInfo);
      this.updateUI();
      // Also auto-remove cancelled items similar to completed ones
      setTimeout(async () => {
        await this.removeDownloadItem(downloadId);
      }, 700);
    });

    this.state.on('downloadRemoved', (downloadId) => {
      this.ui.removeDownloadItem(downloadId);
      this.updateUI();
    });

    // Respond to general state changes (e.g., cross-tab sync reloads)
    this.state.on('stateChanged', () => {
      this.updateUI();
    });

    this.state.on('autoCollapsed', () => {
      if (this.config.behavior.autoHideWhenEmpty) {
        this.hide();
      }
    });

    // Keep UI in sync if hidden state is changed elsewhere
    this.state.on('panelHiddenStateChanged', (hidden) => {
      if (hidden) this.ui.hidePanel(); else this.ui.showPanel();
    });
  }

  /**
   * Bind UI events to actions
   */
  bindUIEvents() {
    // Backward-compat: if panel visibility toggled, sync collapsed state
    this.ui.on('panelToggled', (isVisible) => {
      this.state.setCollapsed(!isVisible);
    });

    // New: collapse/expand only hides/shows content, not the panel itself
    this.ui.on('collapseToggled', (collapsed) => {
      this.state.setCollapsed(collapsed);
    });

    this.ui.on('cancelDownload', (downloadId) => {
      this.cancelDownload(downloadId);
    });

    this.ui.on('removeDownload', (downloadId) => {
      console.log(`Download manager received removeDownload event for:`, downloadId);
      console.log(`Stack trace from event handler:`, new Error().stack);
      this.removeDownloadItem(downloadId);
    });

    this.ui.on('cancelAll', () => {
      console.log('cancelAll event received in download manager');
      this.cancelAllDownloads();
    });

    this.ui.on('clearCompleted', () => {
      console.log('clearCompleted event received in download manager');
      this.clearCompletedDownloads();
    });
  }

  /**
   * Update UI with current state
   */
  updateUI() {
    const stats = this.state.getStats();
    // Ensure UI reflects current collapsed state
    if (this.ui && typeof this.ui.setCollapsed === 'function') {
      // Respect user-chosen collapsed state even during active downloads
      this.ui.setCollapsed(this.state.isCollapsed);
    }
    this.ui.updateHeader(stats);

    // Auto-show only if panel is hidden (not just collapsed content)
    if (stats.hasActive && this.config.behavior.autoShowOnDownload && this.state.isHidden) {
      this.show();
    }

    // Auto-hide if empty and configured. Start the timer even if the panel
    // is already collapsed so that follower tabs also slide the panel out.
    if (stats.isEmpty && this.config.behavior.autoHideWhenEmpty) {
      this.state.startAutoCollapseTimer();
    } else {
      this.state.clearAutoCollapseTimer();
    }
  }

  /**
   * Update configuration
   * @param {Object} newConfig - New configuration options
   */
  updateConfig(newConfig) {
    this.config = createConfig(newConfig, null);
    this.state.config = this.config;
    this.ui.config = this.config;
    
    // Recreate UI if it exists
    if (this.ui.panel) {
      this.ui.destroy();
      this.ui = new DownloadManagerUI(this.config);
      this.initialize(); // This already calls bindUIEvents, so don't call it twice
    }
  }

  /**
   * Clean up resources and destroy the download manager
   */
  destroy() {
    this.state.destroy();
    this.ui.destroy();
  }
}

// Export configuration utilities for external use
export { createConfig, DEFAULT_CONFIG, PRESETS } from './download-manager-config.js';
