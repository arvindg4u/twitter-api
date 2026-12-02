/**
 * `X-Client-Transaction-Id` — the anti-automation header X's web client sends.
 *
 * X rejects a GraphQL call that omits it (SearchTimeline answers 404 without it;
 * with it, 200 — verified live 2026-12-02). The value is NOT random and needs no
 * browser: it is pure math over public data, ported line-for-line here from
 * `twikit/x_client_transaction/` and proven from a Worker:
 *
 *   x.com homepage -> <meta name="twitter-site-verification"> key (base64)
 *   -> the `ondemand.s.<hash>a.js` chunk -> KEY_BYTE indices (`[n], 16`)
 *   -> an SVG `loading-x-anim` path -> a cubic-bezier "animation key"
 *   -> SHA-256(`METHOD!path!time obfiowerehiring animationKey`)
 *   -> XOR with one random byte -> base64 (padding stripped)
 *
 * `#twikit` is a prefix of the keyword, which is why twikit has worked: the same
 * string. The state (key + animation key) is stable for a page build, so it is
 * cached per isolate and rebuilt when the request is refused.
 */
import { parseHTML } from 'linkedom';

const ON_DEMAND_FILE_REGEX = /,(\d+):["']ondemand\.s["']/;
const ON_DEMAND_FILE_REGEX_NEW = /"?(\d+)"?:"ondemand\.s"/;
const ON_DEMAND_HASH_PATTERN = (n: string) => new RegExp(`,${n}:["']([0-9a-f]+)["']`);
const ON_DEMAND_HASH_PATTERN_NEW = (n: string) => new RegExp(`"?${n}"?:"([0-9a-f]{10,})"`);
const INDICES_REGEX = /\[(\d+)\],\s*16/g;
const KEYWORD = 'obfiowerehiring';

export const DEFAULT_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface TidState {
    key: string;
    keyBytes: number[];
    animationKey: string;
}

function b64decode(s: string): number[] {
    const bin = atob(s);
    const out: number[] = [];
    for (let i = 0; i < bin.length; i += 1) out.push(bin.charCodeAt(i));
    return out;
}

function b64encode(bytes: number[]): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
}

function floatToHex(x: number): string {
    const result: string[] = [];
    let quotient = Math.trunc(x);
    const fraction = x - quotient;
    while (quotient > 0) {
        quotient = Math.trunc(x / 16);
        const remainder = Math.trunc(x - quotient * 16);
        result.unshift(remainder > 9 ? String.fromCharCode(remainder + 55) : String(remainder));
        x = quotient;
    }
    if (fraction === 0) return result.join('');
    result.push('.');
    let f = fraction;
    while (f > 0) {
        f *= 16;
        const integer = Math.trunc(f);
        f -= integer;
        result.push(integer > 9 ? String.fromCharCode(integer + 55) : String(integer));
    }
    return result.join('');
}

function isOdd(n: number): number {
    return n % 2 ? -1.0 : 0.0;
}

function cubicCalculate(a: number, b: number, m: number): number {
    return 3.0 * a * (1 - m) * (1 - m) * m + 3.0 * b * (1 - m) * m * m + m * m * m;
}

function cubicGet(curves: number[], time: number): number {
    let startGradient = 0;
    let endGradient = 0;
    let start = 0;
    let mid = 0;
    let end = 1.0;
    if (time <= 0.0) {
        if (curves[0] > 0.0) startGradient = curves[1] / curves[0];
        else if (curves[1] === 0.0 && curves[2] > 0.0) startGradient = curves[3] / curves[2];
        return startGradient * time;
    }
    if (time >= 1.0) {
        if (curves[2] < 1.0) endGradient = (curves[3] - 1.0) / (curves[2] - 1.0);
        else if (curves[2] === 1.0 && curves[0] < 1.0) endGradient = (curves[1] - 1.0) / (curves[0] - 1.0);
        return 1.0 + endGradient * (time - 1.0);
    }
    while (start < end) {
        mid = (start + end) / 2;
        const xEst = cubicCalculate(curves[0], curves[2], mid);
        if (Math.abs(time - xEst) < 0.00001) return cubicCalculate(curves[1], curves[3], mid);
        if (xEst < time) start = mid;
        else end = mid;
    }
    return cubicCalculate(curves[1], curves[3], mid);
}

function interpolate(from: number[], to: number[], f: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < from.length; i += 1) out.push(from[i] * (1 - f) + to[i] * f);
    return out;
}

function rotationMatrix(rotation: number): number[] {
    const rad = (rotation * Math.PI) / 180;
    return [Math.cos(rad), -Math.sin(rad), Math.sin(rad), Math.cos(rad)];
}

function solve(value: number, min: number, max: number, rounding: boolean): number {
    const r = (value * (max - min)) / 255 + min;
    return rounding ? Math.floor(r) : Math.round(r * 100) / 100;
}

function animate(frames: number[], targetTime: number): string {
    const fromColor = [frames[0], frames[1], frames[2], 1].map(Number);
    const toColor = [frames[3], frames[4], frames[5], 1].map(Number);
    const fromRotation = [0.0];
    const toRotation = [solve(Number(frames[6]), 60.0, 360.0, true)];
    const rest = frames.slice(7);
    const curves = rest.map((item, counter) => solve(Number(item), isOdd(counter), 1.0, false));
    const val = cubicGet(curves, targetTime);
    const color = interpolate(fromColor, toColor, val).map((v) => (v > 0 ? v : 0));
    const rotation = interpolate(fromRotation, toRotation, val);
    const matrix = rotationMatrix(rotation[0]);
    const strArr = color.slice(0, -1).map((v) => Math.round(v).toString(16));
    for (let m of matrix) {
        let rounded = Math.round(m * 100) / 100;
        if (rounded < 0) rounded = -rounded;
        const hex = floatToHex(rounded);
        strArr.push(hex.startsWith('.') ? ('0' + hex).toLowerCase() : (hex || '0'));
    }
    strArr.push('0', '0');
    return strArr.join('').replace(/[.-]/g, '');
}

async function sha256(bytes: number[]): Promise<number[]> {
    const d = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    return Array.from(new Uint8Array(d));
}

function textBytes(s: string): number[] {
    return Array.from(new TextEncoder().encode(s));
}

/** Build the per-build state (key + animation key) from x.com's HTML. */
export async function buildState(cookieHeader?: string): Promise<TidState> {
    const res = await fetch('https://x.com', {
        headers: { 'User-Agent': DEFAULT_UA, ...(cookieHeader ? { Cookie: cookieHeader } : {}) },
    });
    const html = await res.text();
    const doc = parseHTML(html).document;
    const meta = doc.querySelector("[name='twitter-site-verification']");
    const key = meta?.getAttribute('content');
    if (!key) throw new Error('could not read the site-verification key from x.com');

    const keyBytes = b64decode(key);

    // KEY_BYTE indices live in the `ondemand.s.<hash>a.js` chunk referenced by the page.
    let indices: number[] = [];
    const m = ON_DEMAND_FILE_REGEX.exec(html) || ON_DEMAND_FILE_REGEX_NEW.exec(html);
    if (m) {
        const chunk = m[1];
        const h1 = ON_DEMAND_HASH_PATTERN(chunk).exec(html);
        const h2 = ON_DEMAND_HASH_PATTERN_NEW(chunk).exec(html);
        const hash = h1 ? h1[1] : h2 ? h2[1] : null;
        if (hash) {
            const jsRes = await fetch(`https://abs.twimg.com/responsive-web/client-web/ondemand.s.${hash}a.js`, {
                headers: { 'User-Agent': DEFAULT_UA },
            });
            const js = await jsRes.text();
            let im: RegExpExecArray | null;
            INDICES_REGEX.lastIndex = 0;
            while ((im = INDICES_REGEX.exec(js))) indices.push(parseInt(im[1], 10));
        }
    }
    if (!indices.length) throw new Error('could not read KEY_BYTE indices from ondemand.s.js');

    const rowIndex = keyBytes[indices[0]] % 16;
    const frameTime = indices.slice(1).reduce((a, idx) => a * (keyBytes[idx] % 16), 1);

    let animationKey: string;
    try {
        const frames = Array.from(doc.querySelectorAll("[id^='loading-x-anim']"));
        const frame = frames[keyBytes[5] % 4] as unknown as { children: Array<{ children: Array<{ getAttribute(n: string): string | null }> }> };
        const d = frame.children[0].children[1].getAttribute('d') as string;
        const arr = d
            .slice(9)
            .split('C')
            .map((part) =>
                part
                    .replace(/[^\d]+/g, ' ')
                    .trim()
                    .split(' ')
                    .filter((x) => x.length)
                    .map(Number),
            );
        animationKey = animate(arr[rowIndex], frameTime / 4096);
    } catch {
        // X replaced the animated SVG with a static logo: derive a deterministic key.
        const fb = await sha256([...keyBytes, ...textBytes('animation-fallback')]);
        animationKey = fb.map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 64);
    }

    return { key, keyBytes, animationKey };
}

/** Compute the header value for one request. */
export async function generateTransactionId(method: string, path: string, state: TidState): Promise<string> {
    const timeNow = Math.floor(Date.now() / 1000) - 1682924400;
    const timeNowBytes = [(timeNow >> 0) & 0xff, (timeNow >> 8) & 0xff, (timeNow >> 16) & 0xff, (timeNow >> 24) & 0xff];
    const hash = await sha256(textBytes(`${method}!${path}!${timeNow}${KEYWORD}${state.animationKey}`));
    const bytesArr = [...state.keyBytes, ...timeNowBytes, ...hash.slice(0, 16), 3];
    const randomNum = Math.floor(Math.random() * 256);
    const out = [randomNum, ...bytesArr.map((b) => b ^ randomNum)];
    return b64encode(out).replace(/=+$/, '');
}

/**
 * Per-isolate state cache: the key is stable for a page build, so rebuild at most
 * once a minute. `invalidate()` is called when X answers with a tid-shaped refusal.
 */
let cached: { state: TidState; at: number } | null = null;
const TTL_MS = 60_000;

export async function getState(cookieHeader?: string): Promise<TidState> {
    if (cached && Date.now() - cached.at < TTL_MS) return cached.state;
    const state = await buildState(cookieHeader);
    cached = { state, at: Date.now() };
    return state;
}

export function invalidateState(): void {
    cached = null;
}
