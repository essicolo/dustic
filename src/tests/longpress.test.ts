import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { longpress } from '$lib/actions/longpress';

describe('longpress', () => {
	let node: HTMLButtonElement;
	let click: ReturnType<typeof vi.fn<() => void>>;
	let options: ReturnType<typeof vi.fn<() => void>>;
	let action: ReturnType<typeof longpress>;

	const pointer = (type: string, init: PointerEventInit = {}) =>
		node.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, ...init }));

	beforeEach(() => {
		vi.useFakeTimers();
		node = document.body.appendChild(document.createElement('button'));
		click = vi.fn<() => void>();
		options = vi.fn<() => void>();
		action = longpress(node, options);
		node.addEventListener('click', click);
	});

	afterEach(() => {
		action.destroy();
		node.remove();
		vi.useRealTimers();
	});

	it('leaves a short press as a click', () => {
		pointer('pointerdown');
		pointer('pointerup');
		node.click();
		expect(click).toHaveBeenCalledOnce();
		expect(options).not.toHaveBeenCalled();
	});

	it('fires once on a long press and swallows only the click that follows', () => {
		pointer('pointerdown');
		vi.advanceTimersByTime(600);
		node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		pointer('pointerup');
		node.click();
		expect(options).toHaveBeenCalledOnce();
		expect(click).not.toHaveBeenCalled();

		pointer('pointerdown');
		pointer('pointerup');
		node.click();
		expect(click).toHaveBeenCalledOnce();
	});

	it('is cancelled by scrolling', () => {
		pointer('pointerdown');
		pointer('pointermove', { clientY: 40 });
		vi.advanceTimersByTime(600);
		expect(options).not.toHaveBeenCalled();
	});

	it('treats a right click as a long press', () => {
		pointer('pointerdown', { button: 2 });
		node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		expect(options).toHaveBeenCalledOnce();
	});
});
