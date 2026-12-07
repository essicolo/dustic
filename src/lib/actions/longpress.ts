// Long-press (touch or mouse) and right-click, as one "more options" gesture.

const DELAY = 500;
/** Finger drift tolerated before the press counts as a scroll. */
const SLOP = 10;

/**
 * Swallow the click that follows a long press, so releasing does not also
 * activate whatever is underneath. Listens on window in the capture phase to
 * run before click-outside handlers on document.
 */
function swallowNextClick(): () => void {
	const swallow = (event: Event) => {
		event.preventDefault();
		event.stopImmediatePropagation();
		off();
	};
	const off = () => {
		window.removeEventListener('click', swallow, true);
		window.removeEventListener('pointerdown', off, true);
		window.removeEventListener('keydown', off, true);
	};
	window.addEventListener('click', swallow, true);
	window.addEventListener('pointerdown', off, true);
	window.addEventListener('keydown', off, true);
	return off;
}

export function longpress(node: HTMLElement, callback: () => void) {
	let handler = callback;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let startX = 0;
	let startY = 0;
	let fired = false;

	const cancel = () => {
		if (timer) clearTimeout(timer);
		timer = null;
	};

	const down = (event: PointerEvent) => {
		// A nested long-press target takes precedence over its container.
		event.stopPropagation();
		cancel();
		fired = false;
		if (event.button !== 0) return;
		startX = event.clientX;
		startY = event.clientY;
		timer = setTimeout(() => {
			timer = null;
			fired = true;
			swallowNextClick();
			handler();
		}, DELAY);
	};

	const move = (event: PointerEvent) => {
		if (timer && Math.hypot(event.clientX - startX, event.clientY - startY) > SLOP) cancel();
	};

	const contextmenu = (event: Event) => {
		event.preventDefault();
		event.stopPropagation();
		// Android sends contextmenu for a long press too: act only once.
		if (fired) return;
		if (timer) {
			cancel();
			fired = true;
			swallowNextClick();
		}
		handler();
	};

	// iOS would otherwise show its own callout or select the text.
	node.style.setProperty('-webkit-touch-callout', 'none');
	node.style.setProperty('-webkit-user-select', 'none');
	node.style.setProperty('user-select', 'none');

	const listeners: [string, EventListener][] = [
		['pointerdown', down as EventListener],
		['pointermove', move as EventListener],
		['pointerup', cancel],
		['pointercancel', cancel],
		['pointerleave', cancel],
		['contextmenu', contextmenu]
	];
	for (const [type, listener] of listeners) node.addEventListener(type, listener);

	return {
		update(next: () => void) {
			handler = next;
		},
		destroy() {
			cancel();
			for (const [type, listener] of listeners) node.removeEventListener(type, listener);
		}
	};
}
