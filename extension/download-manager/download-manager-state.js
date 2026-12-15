/**
 * Download Manager State Management
 * 
 * Handles all download state tracking, lifecycle management, and data operations.
 * This module is framework-agnostic and can be reused across different applications.
 */

export class DownloadManagerState {
  constructor(config = {}) {
    this.config = config;
    
    // Core state (now synchronized via chrome.storage)
    this.activeDownloads = new Map(); // downloadId -> download info
    this.autoCollapseTimer = null;
    this.isCollapsed = false; // content collapsed state (header visible)
    this.isHidden = true;     // panel visibility state (off-screen)
    this.completedHistory = new Map(); // downloadId -> timestamp
    
    // Event listeners for state changes
    this.listeners = new Map(); // event -> Set of callbacks
    
    // Storage key for global state
    this.storageKey = 'downloadManagerGlobalState';
    this.syncInProgress = false;
    // Only one process should write to chrome.storage for downloads
    // Background is the source of truth; content scripts follow (read-only)
    this.isStorageLeader = !!(this.config?.behavior?.storageLeader);
    
    // Initialize storage listener for cross-tab synchronization
    this.initStorageSync();
    
  }

  /**
   * Initialize chrome.storage synchronization for cross-tab state sharing
   */
  async initStorageSync() {
    // Load existing state from storage
    await this.loadFromStorage();
    
    // Listen for storage changes from other tabs
    // Note: The correct event is chrome.storage.onChanged (not chrome.storage.local.onChanged)
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes[this.storageKey] && !this.syncInProgress) {
          // Enable events to update UI but avoid recursive loops by checking syncInProgress
          this.loadFromStorage(true);
        }
      });
    }
  }

  /**
   * Load state from chrome.storage
   * @param {boolean} emitEvents - Whether to emit state change events
   */
  async loadFromStorage(emitEvents = true) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) {
        return;
      }

      const result = await chrome.storage.local.get([this.storageKey]);
      const storedState = result[this.storageKey];
      
      if (storedState && storedState.downloads) {
        // Merge-based synchronization to prevent regressions and flicker
        const prevMap = new Map(this.activeDownloads);

        const filteredDownloads = {};
        const now = Date.now();
        const lingerMs = (this.config?.behavior?.lingerAfterCompleteMs ?? 2000);
        // Track ids that are completing and still within linger window in storage
        const lingerIds = new Set();
        try {
          for (const [id, info] of Object.entries(storedState.downloads || {})) {
            const statusStr = String(info?.status || '').toLowerCase();
            const isTerminated = (info?.isCompleted === true) || (info?.isCancelled === true) || (typeof info?.progress === 'number' && info.progress >= 100) || /failed|error|interrupted/.test(statusStr);
            if (!isTerminated) continue;
            const until = typeof info?.lingerUntil === 'number' ? info.lingerUntil : 0;
            if (until && now < until) {
              lingerIds.add(id);
            }
          }
        } catch (_) {}

        // Upsert or update items from storage
        Object.entries(storedState.downloads).forEach(([id, info]) => {
          const statusStr = (info.status || '').toLowerCase();
          const isCancelled = info.isCancelled || statusStr.includes('cancelled') || statusStr.includes('canceled');
          const isFailed = statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted');
          const isCompleted = !!info.isCompleted || (info.progress >= 100);
          if (isCancelled || isFailed || isCompleted) {
            return; // Do not rehydrate cancelled/failed into active state
          }

          const prev = prevMap.get(id);
          // Accept only fresher updates (by lastUpdate or progress)
          const isFresher = !prev ||
            (typeof info.lastUpdate === 'number' && typeof prev.lastUpdate === 'number' && info.lastUpdate >= prev.lastUpdate) ||
            ((info.progress || 0) >= (prev.progress || 0));

          if (!prev) {
            this.activeDownloads.set(id, info);
            filteredDownloads[id] = info;
            if (emitEvents) this.emit('downloadAdded', id, info);
          } else if (isFresher) {
            this.activeDownloads.set(id, { ...prev, ...info });
            filteredDownloads[id] = { ...prev, ...info };
            if (emitEvents) this.emit('downloadUpdated', id, this.activeDownloads.get(id), prev);
          } else {
            // Keep previous state, still include it when computing removals
            filteredDownloads[id] = prev;
          }
        });

        // Handle removals (items no longer present in storage)
        const newIds = new Set(Object.keys(filteredDownloads));
        for (const [prevId, prevInfo] of prevMap.entries()) {
          if (!newIds.has(prevId)) {
            // If storage indicates this id is lingering as completed, do not remove yet
            if (lingerIds.has(prevId)) {
              continue;
            }
            this.activeDownloads.delete(prevId);
            if (emitEvents) this.emit('downloadRemoved', prevId, prevInfo);
          }
        }

        // Sync collapse state
        this.isCollapsed = storedState.isCollapsed || false;

        if (emitEvents) this.emit('stateChanged');
      }
    } catch (error) {
      console.error('Failed to load state from storage:', error);
    }
  }

  /**
   * Save state to chrome.storage for cross-tab synchronization
   */
  async saveToStorage() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) {
        return;
      }
      // Only the storage leader should persist download items
      if (!this.isStorageLeader) {
        return;
      }

      this.syncInProgress = true;

      // Convert Map to plain object for storage
      const downloadsObj = {};
      this.activeDownloads.forEach((info, id) => {
        downloadsObj[id] = info;
      });

      const stateToStore = {
        downloads: downloadsObj,
        isCollapsed: this.isCollapsed,
        lastUpdate: Date.now()
      };

      await chrome.storage.local.set({ [this.storageKey]: stateToStore });

      setTimeout(() => {
        this.syncInProgress = false;
      }, 100); // Brief delay to avoid sync loops
      
    } catch (error) {
      console.error('Failed to save state to storage:', error);
      this.syncInProgress = false;
    }
  }

  /**
   * Persist only the collapsed state without touching downloads
   */
  async persistCollapsedOnly() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) return;
      this.syncInProgress = true;
      const result = await chrome.storage.local.get([this.storageKey]);
      const current = result[this.storageKey] || { downloads: {} };
      await chrome.storage.local.set({ [this.storageKey]: {
        downloads: current.downloads || {},
        isCollapsed: this.isCollapsed,
        lastUpdate: Date.now()
      }});
      setTimeout(() => { this.syncInProgress = false; }, 100);
    } catch (e) {
      console.error('Failed to persist collapsed state:', e);
      this.syncInProgress = false;
    }
  }

  /**
   * Set panel hidden/visible (does not persist across tabs)
   */
  setHidden(hidden) {
    this.isHidden = !!hidden;
    this.emit('panelHiddenStateChanged', this.isHidden);
  }

  /**
   * Add a download to tracking
   * @param {string} downloadId - Unique download identifier
   * @param {Object} downloadInfo - Download information
   */
  async addDownload(downloadId, downloadInfo) {
    const info = {
      id: downloadId,
      filename: downloadInfo.filename || 'Unknown',
      progress: downloadInfo.progress || 0,
      status: downloadInfo.status || 'Downloading...',
      startTime: Date.now(),
      isCompleted: false,
      isCancelled: false,
      downloaded: downloadInfo.downloaded || 0,
      total: downloadInfo.total || 0,
      speed: downloadInfo.speed || '',
      ...downloadInfo
    };

    const statusLower = String(info.status || '').toLowerCase();
    const autoComplete = this.shouldAutoComplete(statusLower, info.progress);

    if (autoComplete) {
      info.isCompleted = true;
      info.completedTime = Date.now();
      if (!this.statusLooksCompleted(statusLower)) {
        info.status = this.config.labels?.completed || 'Completed';
      }
    }

    this.activeDownloads.set(downloadId, info);
    
    // Save to storage only if this instance is the storage leader
    if (this.isStorageLeader) {
      await this.saveToStorage();
    }
    
    this.emit('downloadAdded', downloadId, info);

    if (autoComplete) {
      this.emit('downloadCompleted', downloadId, info);
    }

    this.emit('stateChanged');

    return info;
  }

  /**
   * Update download progress
   * @param {string} downloadId - Download identifier
   * @param {Object} updates - Progress updates
   */
  async updateDownload(downloadId, updates) {
    const existing = this.activeDownloads.get(downloadId);
    if (!existing) {
      return null;
    }

    // Prevent progress regressions from out-of-order events
    const safeProgress = (typeof updates.progress === 'number')
      ? Math.max(existing.progress || 0, updates.progress)
      : existing.progress;

    const updated = {
      ...existing,
      ...updates,
      ...(typeof updates.progress === 'number' ? { progress: safeProgress } : {}),
      lastUpdate: Date.now()
    };

    // Handle completion heuristics to auto-clear finished items
    const newStatusLower = String(updates.status || updated.status || '').toLowerCase();
    const progressForCheck = typeof updates.progress === 'number' ? updates.progress : updated.progress;
    const shouldComplete = this.shouldAutoComplete(newStatusLower, progressForCheck);
    if (shouldComplete && !existing.isCompleted) {
      updated.isCompleted = true;
      updated.completedTime = Date.now();
      if (!this.statusLooksCompleted(newStatusLower)) {
        updated.status = this.config.labels?.completed || 'Completed';
      }
      this.emit('downloadCompleted', downloadId, updated);
    }

    // Handle cancellation
    if (updates.isCancelled && !existing.isCancelled) {
      updated.isCancelled = true;
      updated.status = this.config.labels?.cancelled || 'Cancelled';
      this.emit('downloadCancelled', downloadId, updated);
    }

    this.activeDownloads.set(downloadId, updated);
    
    // Save to storage only if this instance is the storage leader
    if (this.isStorageLeader) {
      await this.saveToStorage();
    }
    
    this.emit('downloadUpdated', downloadId, updated, existing);
    this.emit('stateChanged');
    
    return updated;
  }

  /**
   * Remove a download from tracking
   * @param {string} downloadId - Download identifier
   */
  async removeDownload(downloadId) {
    const downloadInfo = this.activeDownloads.get(downloadId);
    if (!downloadInfo) return false;

    this.activeDownloads.delete(downloadId);

    if (downloadInfo?.isCompleted) {
      this.markRecentlyCompleted(downloadId);
    }

    // Save to storage only if this instance is the storage leader
    if (this.isStorageLeader) {
      await this.saveToStorage();
    }
    
    this.emit('downloadRemoved', downloadId, downloadInfo);
    this.emit('stateChanged');
    
    return true;
  }

  /**
   * Get download information
   * @param {string} downloadId - Download identifier
   * @returns {Object|null} Download info or null if not found
   */
  getDownload(downloadId) {
    return this.activeDownloads.get(downloadId) || null;
  }

  /**
   * Get all downloads
   * @returns {Map} All active downloads
   */
  getAllDownloads() {
    return new Map(this.activeDownloads);
  }

  /**
   * Get downloads by status
   * @param {Function|string} filter - Filter function or status string
   * @returns {Array} Filtered downloads as [id, info] pairs
   */
  getDownloadsByFilter(filter) {
    const filterFn = typeof filter === 'string' 
      ? ([id, info]) => info.status === filter
      : filter;
      
    return Array.from(this.activeDownloads.entries()).filter(filterFn);
  }

  /**
   * Get active (non-completed) downloads
   * @returns {Array} Active downloads as [id, info] pairs
   */
  getActiveDownloads() {
    // Exclude completed, cancelled, and failed/error/interrupted items from active set
    return this.getDownloadsByFilter(([id, info]) => {
      const s = (info.status || '').toLowerCase();
      const isFailed = s.includes('failed') || s.includes('error') || s.includes('interrupted');
      return !info.isCompleted && !info.isCancelled && !isFailed;
    });
  }

  /**
   * Get completed downloads
   * @returns {Array} Completed downloads as [id, info] pairs
   */
  getCompletedDownloads() {
    return this.getDownloadsByFilter(([id, info]) => info.isCompleted);
  }

  /**
   * Clear completed downloads, keeping only the most recent ones
   */
  async clearCompletedDownloads() {
    // Remove completed, cancelled, and failed downloads for better UX
    const completed = this.getCompletedDownloads();
    const cancelled = this.getDownloadsByFilter(([id, info]) => info.isCancelled);
    const failed = this.getDownloadsByFilter(([id, info]) =>
      (info.status || '')
        .toLowerCase()
        .match(/failed|error|interrupted/)
    );

    if (completed.length === 0 && cancelled.length === 0 && failed.length === 0) {
      return [];
    }

    const removedIds = [];
    for (const [id] of [...completed, ...cancelled, ...failed]) {
      const ok = await this.removeDownload(id);
      if (ok) removedIds.push(id);
    }

    return removedIds;
  }

  /**
   * Cancel all active downloads
   * @returns {Array} Array of cancelled download IDs
   */
  cancelAllDownloads() {
    const active = this.getActiveDownloads();
    const cancelledIds = [];

    active.forEach(([id, info]) => {
      if (this.updateDownload(id, { isCancelled: true })) {
        cancelledIds.push(id);
      }
    });

    return cancelledIds;
  }

  /**
   * Get download statistics
   * @returns {Object} Download statistics
   */
  getStats() {
    const all = Array.from(this.activeDownloads.values());
    const active = all.filter(info => !info.isCompleted && !info.isCancelled);
    const completed = all.filter(info => info.isCompleted);
    const cancelled = all.filter(info => info.isCancelled);
    const failed = all.filter(info => {
      const s = (info.status || '').toLowerCase();
      return s.includes('failed') || s.includes('error') || s.includes('interrupted');
    });

    return {
      total: all.length,
      active: active.length,
      completed: completed.length,
      cancelled: cancelled.length,
      failed: failed.length,
      isEmpty: all.length === 0,
      hasActive: active.length > 0,
    };
  }

  /**
   * Determine whether a download should auto-complete based on status/progress
   */
  shouldAutoComplete(statusLower, progress) {
    const progressValue = typeof progress === 'number' ? progress : Number(progress);
    if (!Number.isFinite(progressValue) || progressValue < 100) {
      return false;
    }

    let normalized = typeof statusLower === 'string' ? statusLower : String(statusLower || '');
    normalized = normalized.toLowerCase();

    if (!normalized) {
      return true;
    }

    if (this.isPrematureStatus(normalized)) {
      return false;
    }

    if (this.statusLooksCompleted(normalized)) {
      return true;
    }

    return true;
  }

  /**
   * Whether status explicitly indicates completion
   */
  statusLooksCompleted(statusLower) {
    if (typeof statusLower !== 'string') {
      statusLower = String(statusLower || '');
    }
    statusLower = statusLower.toLowerCase();
    const completionPatterns = [
      /complete|completed|finished/,
      /downloaded/,
      /download complete/,
      /download completed/,
      /ready in browser/,
      /download ready\b/,
      /ready to save/,
      /saved to downloads/,
      /file saved/,
      /ready for download/
    ];
    return completionPatterns.some((pattern) => pattern.test(statusLower));
  }

  /**
   * Guard statuses that should not mark completion yet
   */
  isPrematureStatus(statusLower) {
    if (typeof statusLower !== 'string') {
      statusLower = String(statusLower || '');
    }
    statusLower = statusLower.toLowerCase();
    const prematurePatterns = [
      /started in browser/,
      /download started/,
      /processing/,
      /preparing/,
      /initializ/,
      /finaliz/,
      /merg/,
      /mux/,
      /transcod/,
      /converting/,
      /stitch/,
      /assembling/
    ];
    return prematurePatterns.some((pattern) => pattern.test(statusLower));
  }

  /**
   * Store recent completions to ignore duplicate final updates
   */
  markRecentlyCompleted(downloadId) {
    this.pruneCompletedHistory();
    this.completedHistory.set(downloadId, Date.now());
  }

  /**
   * Whether a download was recently completed (and removed)
   */
  wasRecentlyCompleted(downloadId) {
    this.pruneCompletedHistory();
    return this.completedHistory.has(downloadId);
  }

  /**
   * Keep recent completion map bounded
   */
  pruneCompletedHistory() {
    const now = Date.now();
    const ttl = 60 * 1000; // 1 minute
    for (const [id, ts] of this.completedHistory.entries()) {
      if (now - ts > ttl) {
        this.completedHistory.delete(id);
      }
    }
  }

  /**
   * Set collapse state
   * @param {boolean} collapsed - Whether the UI should be collapsed
   */
  async setCollapsed(collapsed) {
    if (this.isCollapsed !== collapsed) {
      this.isCollapsed = collapsed;
      // Persist collapse state without rewriting downloads
      await this.persistCollapsedOnly();
      
      this.emit('collapseChanged', collapsed);
    }
  }

  /**
   * Toggle collapse state
   * @returns {boolean} New collapsed state
   */
  toggleCollapsed() {
    const newState = !this.isCollapsed;
    this.setCollapsed(newState);
    return newState;
  }

  /**
   * Start auto-collapse timer
   * @param {number} delay - Delay in milliseconds
   */
  startAutoCollapseTimer(delay = null) {
    this.clearAutoCollapseTimer();
    
    const timeout = delay || this.config.ui?.autoHideAfterComplete || 8000;
    
    if (timeout <= 0) {
      return; // Disabled
    }
    
    const stats = this.getStats();
    
    this.autoCollapseTimer = setTimeout(() => {
      const currentStats = this.getStats();
      
      if (!currentStats.hasActive && this.config.behavior?.autoHideWhenEmpty) {
        this.setCollapsed(true);
        this.emit('autoCollapsed');
      }
    }, timeout);
  }

  /**
   * Clear auto-collapse timer
   */
  clearAutoCollapseTimer() {
    if (this.autoCollapseTimer) {
      clearTimeout(this.autoCollapseTimer);
      this.autoCollapseTimer = null;
    }
  }

  /**
   * Event system for state changes
   */
  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(callback);
  }

  off(event, callback) {
    const eventListeners = this.listeners.get(event);
    if (eventListeners) {
      eventListeners.delete(callback);
    }
  }

  emit(event, ...args) {
    const eventListeners = this.listeners.get(event);
    if (eventListeners) {
      eventListeners.forEach(callback => {
        try {
          callback(...args);
        } catch (error) {
          console.error(`Error in event listener for ${event}:`, error);
        }
      });
    }
  }

  /**
   * Clean up resources
   */
  destroy() {
    this.clearAutoCollapseTimer();
    this.listeners.clear();
    this.activeDownloads.clear();
    
    // Clean up storage listener
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      // Chrome doesn't provide a handle to remove specific listeners we added above.
      // Mark this instance as destroyed so callbacks (which check instance state) can ignore events.
      this.isDestroyed = true;
    }
    
  }
}
