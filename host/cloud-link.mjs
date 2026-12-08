/**
 * 云自动化入口：把「本机的凌汐登录态」换成「云服务的会话令牌」。
 *
 * 为什么走宿主而不是界面直连：
 *   凌汐的 access_token 只存在宿主的 auth.json 里，界面从来没有过它。
 *   界面要连云端沙盒，就得有云端会话令牌；这个兑换过程放在宿主做，
 *   界面拿到的只是「云服务的会话令牌」，泄漏面比泄漏凌汐令牌小得多。
 *
 * 落盘：%APPDATA%/Veyra/cloud.json —— { base, token, expiresAt, sub }
 * base 可以用环境变量 VEYRA_CLOUD_URL 覆盖（调试时指向另一台服务器）。
 */
import fs from "node:fs";
import path from "node:path";
import * as auth from "./auth.mjs";

const CONFIG_DIR = path.join(process.env.APPDATA || process.env.HOME || ".", "Veyra");
const FILE = path.join(CONFIG_DIR, "cloud.json");
const DEFAULT_BASE = (process.env.VEYRA_CLOUD_URL || "http://127.0.0.1:7788").replace(/\/+$/, "");

function read() {
	try {
		const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));

		return {
			base: typeof raw?.base === "string" && raw.base ? raw.base.replace(/\/+$/, "") : DEFAULT_BASE,
			expiresAt: Number(raw?.expiresAt ?? 0),
			sub: typeof raw?.sub === "string" ? raw.sub : "",
			token: typeof raw?.token === "string" ? raw.token : ""
		};
	} catch {
		return { base: DEFAULT_BASE, expiresAt: 0, sub: "", token: "" };
	}
}

function write(next) {
	try {
		fs.mkdirSync(CONFIG_DIR, { recursive: true });
		fs.writeFileSync(FILE, JSON.stringify(next, null, 2), "utf8");
	} catch {
		/* 只读盘：本次进程内仍然可用 */
	}
}

let cached = read();

export function cloudBase() {
	return cached.base || DEFAULT_BASE;
}

/** 用宿主的凌汐 token 换云端会话令牌；已登录且没过期就直接复用 */
export async function login({ base } = {}) {
	const target = (base || cloudBase()).replace(/\/+$/, "");

	if (cached.token && cached.base === target && cached.expiresAt - Date.now() > 60_000) {
		return status();
	}

	const accessToken = await auth.token();

	if (!accessToken) throw new Error("还没登录凌汐，先在本机登录");

	const res = await fetch(`${target}/api/login`, {
		body: JSON.stringify({ access_token: accessToken }),
		headers: { "content-type": "application/json" },
		method: "POST",
		signal: AbortSignal.timeout(20_000)
	});

	const text = await res.text();
	let data = null;

	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		throw new Error(`云端返回了非 JSON（HTTP ${res.status}）`);
	}

	if (!res.ok || !data?.token) {
		throw new Error(data?.detail || data?.error || `云端登录失败（HTTP ${res.status}）`);
	}

	cached = {
		base: target,
		expiresAt: Number(data.expiresAt ?? 0) * 1000,
		sub: String(data.user?.sub ?? ""),
		token: String(data.token)
	};
	write(cached);

	return status();
}

export function clear() {
	cached = { ...read(), expiresAt: 0, token: "" };
	write(cached);

	return status();
}

/** 界面要的东西：地址 + 令牌 + 是否有效 + 沙盒状态（顺手探一下活着没） */
export async function status() {
	const out = {
		base: cloudBase(),
		expiresAt: cached.expiresAt,
		loggedIn: Boolean(cached.token) && cached.expiresAt - Date.now() > 60_000,
		sandbox: null,
		sub: cached.sub,
		token: cached.token
	};

	if (!out.loggedIn) return out;

	try {
		const res = await fetch(`${out.base}/api/me`, {
			headers: { authorization: `Bearer ${out.token}` },
			signal: AbortSignal.timeout(6000)
		});

		if (res.status === 401) {
			out.loggedIn = false;
			out.token = "";
			write({ ...cached, expiresAt: 0, token: "" });

			return out;
		}

		if (res.ok) {
			const me = await res.json();

			out.sandbox = me?.sandbox ?? null;
			out.profile = me?.profile ?? null;
			out.driver = me?.driver ?? null;
		}
	} catch {
		/* 云端没起：保持「已登录」但沙盒为空，界面显示离线 */
	}

	return out;
}

/** MCP 配置里要用的完整地址（带令牌查询串） */
export function mcpUrl(token) {
	return `${cloudBase()}/mcp?token=${encodeURIComponent(token ?? cached.token)}`;
}
