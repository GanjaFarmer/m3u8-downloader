(() => {
	if (window.__VDP_PAGE_BRIDGE__) return;
	const BRIDGE_MAGIC = '__VDP_HLS_BRIDGE__';
	const activeRequests = new Map();

	async function fetchWithPageContext(payload) {
		const { requestId, url, options } = payload || {};
		if (!requestId || !url) return;
		const controller = new AbortController();
		activeRequests.set(requestId, controller);
		try {
			const response = await fetch(url, Object.assign({}, options || {}, { signal: controller.signal }));
			const arrayBuffer = await response.arrayBuffer();
			const headers = {};
			try {
				response.headers.forEach((value, key) => { headers[key] = value; });
			} catch (_) { /* ignore header enumeration failures */ }
			window.postMessage({
				type: `${BRIDGE_MAGIC}:response`,
				requestId,
				ok: true,
				status: response.status,
				statusText: response.statusText,
				headers,
				body: arrayBuffer,
			}, '*', [arrayBuffer]);
		} catch (error) {
			window.postMessage({
				type: `${BRIDGE_MAGIC}:response`,
				requestId,
				ok: false,
				error: error && error.message ? error.message : String(error),
			}, '*');
		} finally {
			activeRequests.delete(requestId);
		}
	}

	window.addEventListener('message', (event) => {
		if (!event || !event.data || event.source !== window) return;
		const { type } = event.data;
		if (type === `${BRIDGE_MAGIC}:fetch`) {
			fetchWithPageContext(event.data);
		} else if (type === `${BRIDGE_MAGIC}:abort`) {
			const controller = activeRequests.get(event.data.requestId);
			if (controller) {
				try { controller.abort(); } catch (_) {}
			}
		}
	});

	window.__VDP_PAGE_BRIDGE__ = true;
})();
