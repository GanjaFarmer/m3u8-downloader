(function initVdpLogger() {
	let existing = null;
	try {
		if (typeof globalThis !== 'undefined') {
			existing = globalThis.__VDP_LOGGER_SINGLETON__ || globalThis.VDPLogger || null;
		}
	} catch (_) { /* ignore */ }

	if (existing && typeof existing === 'object') {
		try { if (typeof globalThis !== 'undefined') globalThis.VDPLogger = existing; } catch (_) {}
		try {
			if (typeof globalThis !== 'undefined' && !globalThis.__VDP_LOGGER_PATCHED__ && typeof existing.patchConsole === 'function') {
				existing.patchConsole();
				globalThis.__VDP_LOGGER_PATCHED__ = true;
			}
		} catch (_) {}
		try { if (typeof module !== 'undefined' && module.exports) module.exports = existing; } catch (_) {}
		return;
	}

	const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 90 };
	const SITE_LEVEL_MAP = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };

	function siteLevel() {
		try {
			const sc = globalThis.SiteConfig || {};
			const raw = SITE_LEVEL_MAP[String(sc.LOG_LEVEL || '').toLowerCase()];
			if (raw && raw in LEVELS) return raw;
		} catch (_) {}
		return null;
	}

	function envLevel() {
		try {
			const raw = String(globalThis.VDP_LOG_LEVEL || '').toLowerCase();
			if (raw in LEVELS) return raw;
		} catch (_) {}
		return null;
	}

	function stripEmojis(input) {
		// Keep logs ASCII-clean to avoid mojibake in mirrored logs and reduce noise.
		try {
			if (typeof input !== 'string') return input;
			return input
				.replace(/[\u{1F000}-\u{1FAFF}]/gu, '')
				.replace(/[\u{2600}-\u{27BF}]/gu, '')
				.replace(/[\u200D\uFE0E\uFE0F]/g, '')
				.replace(/\s{2,}/g, ' ')
				.trim();
		} catch (_) {
			return input;
		}
	}

	function sanitizeArgs(args) {
		if (!Array.isArray(args)) return [];
		return args.map((a) => (typeof a === 'string' ? stripEmojis(a) : a));
	}

	const state = {
		level: envLevel() || siteLevel() || 'info',
		prefix: 'SERP'
	};

	function getEffectiveLevel() {
		return envLevel() || siteLevel() || state.level;
	}

	function shouldMirror() {
		try { return !!(globalThis.SiteConfig && globalThis.SiteConfig.LOG_MIRROR_TO_BG); }
		catch (_) { return false; }
	}

	function sendMirror(level, prefix, args) {
		if (!shouldMirror()) return;
		try {
			const runtime = globalThis.chrome && chrome.runtime;
			if (!runtime || !runtime.sendMessage) return;
			const safeArgs = [];
			for (const arg of sanitizeArgs(args || [])) {
				if (arg instanceof Error) {
					safeArgs.push({ name: arg.name, message: arg.message, stack: arg.stack });
					continue;
				}
				try {
					safeArgs.push(JSON.parse(JSON.stringify(arg)));
				} catch (_) {
					try { safeArgs.push(String(arg)); } catch (err) { safeArgs.push('[unserializable]'); }
				}
			}
			const pageUrl = (typeof location !== 'undefined' && location && location.href) ? location.href : '';
			runtime.sendMessage({ type: 'LOG_MIRROR', level, prefix, args: safeArgs, pageUrl, ts: Date.now() });
		} catch (_) { /* ignore */ }
	}

	const originalConsole = (() => {
		try {
			const c = console || {};
			const noop = function () { };
			return {
				log: (c.log || noop).bind(console),
				info: (c.info || c.log || noop).bind(console),
				warn: (c.warn || c.log || noop).bind(console),
				error: (c.error || c.log || noop).bind(console),
				debug: (c.debug || c.log || noop).bind(console),
				trace: (c.trace || c.log || noop).bind(console),
			};
		} catch (_) {
			const noop = function () { };
			return { log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop };
		}
	})();

	function shouldLog(method) {
		const threshold = LEVELS[getEffectiveLevel()] ?? LEVELS.info;
		const levelValue = LEVELS[method] ?? LEVELS.info;
		return levelValue >= threshold;
	}

	function formatArgs(args) {
		const time = new Date().toISOString();
		return [`${time} [${state.prefix}]`, ...sanitizeArgs(args)];
	}

	const logger = {
		setLevel(level) {
			const raw = String(level || '').toLowerCase();
			if (raw in LEVELS) state.level = raw;
			return state.level;
		},
		getLevel() { return state.level; },
		setPrefix(prefix) {
			state.prefix = String(prefix || 'SERP');
			return state.prefix;
		},
		getPrefix() { return state.prefix; },
		debug(...args) {
			if (!shouldLog('debug')) return;
			try { originalConsole.debug(...formatArgs(args)); } catch (_) { }
			sendMirror('debug', state.prefix, args);
		},
		info(...args) {
			if (!shouldLog('info')) return;
			try { originalConsole.info(...formatArgs(args)); } catch (_) { }
			sendMirror('info', state.prefix, args);
		},
		warn(...args) {
			if (!shouldLog('warn')) return;
			try { originalConsole.warn(...formatArgs(args)); } catch (_) { }
			sendMirror('warn', state.prefix, args);
		},
		error(...args) {
			if (!shouldLog('error')) return;
			try { originalConsole.error(...formatArgs(args)); } catch (_) { }
			sendMirror('error', state.prefix, args);
		},
		trace(...args) {
			if (!shouldLog('debug')) return;
			try { originalConsole.trace(...formatArgs(args)); } catch (_) { }
			sendMirror('debug', state.prefix, args);
		},
		patchConsole() {
			try {
				const map = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug', trace: 'trace' };
				Object.entries(map).forEach(([from, to]) => {
					const fn = (...args) => logger[to](...args);
					try { Object.defineProperty(fn, 'name', { value: `vdpLogger_${to}` }); } catch (_) { }
					try { console[from] = fn; } catch (_) { }
				});
			} catch (_) { /* ignore */ }
		},
	};

	try { if (typeof globalThis !== 'undefined') globalThis.VDPLogger = logger; } catch (_) {}
	try { if (typeof globalThis !== 'undefined') globalThis.__VDP_LOGGER_SINGLETON__ = logger; } catch (_) {}
	try {
		if (typeof globalThis !== 'undefined' && !globalThis.__VDP_LOGGER_PATCHED__) {
			logger.patchConsole();
			globalThis.__VDP_LOGGER_PATCHED__ = true;
		}
	} catch (_) {}
	try { if (typeof module !== 'undefined' && module.exports) module.exports = logger; } catch (_) {}
})();

