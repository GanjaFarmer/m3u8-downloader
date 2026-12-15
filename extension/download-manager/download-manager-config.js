/**
 * Download Manager Configuration
 * 
 * This configuration makes the download manager reusable across different apps
 * by allowing customization of behavior, styling, and integration points.
 */

export const DEFAULT_CONFIG = {
  // UI Configuration
  ui: {
    position: 'right',           // 'left' | 'right' | 'top' | 'bottom'
    theme: 'dark',               // 'light' | 'dark' | 'auto'
    maxVisibleDownloads: 5,      // Max downloads to show before scrolling
    autoHideAfterComplete: 8000, // Auto-hide delay after completion (ms)
    enableAnimations: true,      // Enable/disable UI animations
    compactMode: false,          // Compact layout for smaller screens
  },

  // Behavior Configuration  
  behavior: {
    autoShowOnDownload: true,    // Show panel when download starts
    autoHideWhenEmpty: true,     // Hide when no downloads
    maxCompletedToKeep: 3,       // Max completed downloads to keep
    enableCrossTabSync: true,    // Sync downloads across tabs
    enableCancelAll: true,       // Show "Cancel All" button
    enableClearCompleted: true,  // Show "Clear Completed" button
    lingerAfterCompleteMs: 2000, // Keep completed cards visible briefly
  },

  // Integration Configuration
  integration: {
    parentSelector: 'body',      // Where to append the download manager
    messageNamespace: 'default', // Namespace for chrome.runtime messages
    globalFunctionPrefix: '',    // Prefix for window global functions
    cssPrefix: 'dm',             // CSS class prefix
    zIndexBase: 2147483647,          // Base z-index for layering
  },

  // Labels/Text (for i18n support)
  labels: {
    title: 'Downloads',
    noActiveDownloads: '(0 active)',
    activeDownloads: '({count} active)',
    cancelAll: 'Cancel all active downloads',
    clearCompleted: 'Clear completed',
    collapse: 'Collapse',
    downloading: 'Downloading...',
    completed: 'Completed',
    cancelled: 'Cancelled',
    failed: 'Failed',
  },

  // Styling Configuration
  styles: {
    primaryColor: '#4CAF50',
    backgroundColor: '#2d2d2d',
    textColor: '#ffffff',
    borderRadius: '8px',
    boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
    fontFamily: 'system-ui, -apple-system, sans-serif',
    fontSize: '14px',
  },

  // Event Callbacks (for custom integration)
  callbacks: {
    onDownloadStart: null,       // (downloadId, filename) => {}
    onDownloadProgress: null,    // (downloadId, progress) => {}
    onDownloadComplete: null,    // (downloadId, filename) => {}
    onDownloadCancelled: null,   // (downloadId) => {}
    onDownloadFailed: null,      // (downloadId, error) => {}
    onPanelShow: null,           // () => {}
    onPanelHide: null,           // () => {}
  }
};

/**
 * Preset configurations for common use cases
 */
export const PRESETS = {
  // Minimal configuration for embedding in other apps
  minimal: {
    ui: {
      position: 'bottom',
      theme: 'light',
      compactMode: true,
      enableAnimations: false,
    },
    behavior: {
      autoShowOnDownload: false,
      enableCancelAll: false,
      enableClearCompleted: false,
    }
  },

  // Mobile-optimized configuration
  mobile: {
    ui: {
      position: 'bottom',
      compactMode: true,
      maxVisibleDownloads: 3,
    },
    behavior: {
      autoHideAfterComplete: 5000,
    }
  },

  // Enterprise configuration with extended features
  enterprise: {
    ui: {
      maxVisibleDownloads: 10,
      autoHideAfterComplete: 0, // Never auto-hide
    },
    behavior: {
      maxCompletedToKeep: 10,
      enableCrossTabSync: true,
    }
  }
};

/**
 * Create configuration by merging default config with custom options
 * @param {Object} customConfig - Custom configuration overrides
 * @param {string} preset - Optional preset name to use as base
 * @returns {Object} Merged configuration
 */
export function createConfig(customConfig = {}, preset = null) {
  let baseConfig = { ...DEFAULT_CONFIG };
  
  // Apply preset if specified
  if (preset && PRESETS[preset]) {
    baseConfig = deepMerge(baseConfig, PRESETS[preset]);
  }
  
  // Apply custom overrides
  return deepMerge(baseConfig, customConfig);
}

/**
 * Deep merge utility for configuration objects
 */
function deepMerge(target, source) {
  const result = { ...target };
  
  for (const key in source) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      result[key] = source[key];
    }
  }
  
  return result;
}
