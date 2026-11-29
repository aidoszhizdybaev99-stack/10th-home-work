// Telegram-бот на Cloudflare Worker: погода в твоём городе и курсы валют.
// Telegram сам присылает сообщения на адрес /Telegram (webhook).
// Команды: /city (запомнить город), /name (запомнить имя), /weather (погода),
// /planes (самолёты над городом) и /rates (курсы).
// Без команды: название города — погода, название валюты — курс.

import { env } from "cloudflare:workers";
import { webhookSecret } from "./secret.ts";

interface TelegramUpdate {
	message?: {
		chat: { id: number };
		text?: string;
	};
}

// То, что лежит в KV под ключом «id чата»
// Любого поля может не быть: например, имя уже сказали, а город ещё нет
interface ChatSettings {
	city?: string;
	name?: string;
}

// Ответ поиска города. Если ничего не найдено, results нет вовсе
interface Geocoding {
	results?: {
		name: string;
		latitude: number;
		longitude: number;
	}[];
}

interface Weather {
	current: {
		temperature_2m: number;
		wind_speed_10m: number;
	};
}

// Самолёты рядом с точкой (adsb.lol). Высота в футах, скорость в узлах
interface Planes {
	ac: {
		flight?: string; // позывной рейса
		t?: string; // тип самолёта
		alt_baro?: number | "ground";
		gs?: number;
	}[];
}

// Маршрут рейса по позывному (adsbdb.com)
interface Airport {
	municipality: string; // город по-английски
	iata_code: string;
}

interface Route {
	response: {
		flightroute?: {
			origin: Airport;
			destination: Airport;
		};
	};
}

interface Currency {
	base: string;
	quote: string;
	rate: number;
}

// ---------- Данные ----------
async function getJson<T>(url: string): Promise<T> {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Ошибка запроса: ${response.status}`);
	}
	return (await response.json()) as T;
}

function getCurrency(base: string, quote: string): Promise<Currency> {
	return getJson<Currency>(`https://api.frankfurter.dev/v2/rate/${base}/${quote}`);
}

// ---------- Тексты ответов ----------
async function cityText(chatId: number, city: string): Promise<string> {
	if (!city) return "Напиши /city и свой город, например: /city Астана";

	await saveSettings(chatId, { city });
	return `✅ Запомнил город: ${city}`;
}

async function nameText(chatId: number, name: string): Promise<string> {
	if (!name) return "Напиши /name и своё имя, например: /name Айдос";

	await saveSettings(chatId, { name });
	return `✅ Приятно познакомиться, ${name}!`;
}

// Меняет только переданные поля, остальные настройки остаются
async function saveSettings(chatId: number, changes: ChatSettings): Promise<void> {
	const settings: ChatSettings = { ...(await readSettings(chatId)), ...changes };
	await env.CITY_KV.put(String(chatId), JSON.stringify(settings));
}

// ChatSettings не гарантирует, что в KV лежит именно это, поэтому проверяем сами.
// Берём только непустые строки. Если записи нет или это не JSON, настроек нет
async function readSettings(chatId: number): Promise<ChatSettings> {
	const raw = await env.CITY_KV.get(String(chatId));
	const settings: ChatSettings = {};
	if (raw === null) return settings;

	try {
		const data = JSON.parse(raw) as { city?: unknown; name?: unknown } | null;
		if (typeof data?.city === "string" && data.city.trim()) settings.city = data.city;
		if (typeof data?.name === "string" && data.name.trim()) settings.name = data.name;
	} catch {
		// Не JSON: считаем, что ничего не сохранено
	}
	return settings;
}

async function weatherText(chatId: number): Promise<string> {
	const { city, name } = await readSettings(chatId);
	if (!city) return "Напиши /city и свой город";

	const weather = await cityWeatherText(city);
	if (!weather) return `Не нашёл город «${city}». Напиши /city и свой город ещё раз`;
	return name ? `${name}, вот погода:\n${weather}` : weather;
}

// Самолёты в воздухе в радиусе 100 км. Без названия берём сохранённый город
async function planesText(chatId: number, wanted: string): Promise<string> {
	const city = wanted || (await readSettings(chatId)).city;
	if (!city) return "Напиши /city и свой город";

	const place = await findPlace(city);
	if (!place) return `Не нашёл город «${city}»`;

	// Радиус задаётся в морских милях: 54 мили — это 100 км
	const { ac } = await getJson<Planes>(
		`https://api.adsb.lol/v2/lat/${place.latitude}/lon/${place.longitude}/dist/54`,
	);
	// Оставляем только те, что летят, а не стоят на земле
	const flying = ac.filter((plane) => typeof plane.alt_baro === "number");
	if (flying.length === 0) return `✈️ ${place.name}: сейчас самолётов рядом не видно`;

	// Маршруты всех пяти самолётов запрашиваем одновременно
	const lines = await Promise.all(
		flying.slice(0, 5).map(async (plane) => {
			const callsign = plane.flight?.trim();
			const height = Math.round(Number(plane.alt_baro) * 0.3048);
			const speed = plane.gs === undefined ? "" : `, ${Math.round(plane.gs * 1.852)} км/ч`;
			const type = plane.t ? ` (${plane.t})` : "";
			const route = callsign ? await routeText(callsign) : "маршрут неизвестен";
			return `${callsign || "без позывного"}${type}: ${route}\n   высота ${height} м${speed}`;
		}),
	);
	return `✈️ ${place.name}, в радиусе 100 км: ${flying.length}\n${lines.join("\n")}\nДанные: adsb.lol, маршруты: adsbdb.com`;
}

// Откуда и куда летит рейс. Знают не все позывные, это не должно ломать весь ответ
async function routeText(callsign: string): Promise<string> {
	try {
		const { response } = await getJson<Route>(
			`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`,
		);
		if (!response.flightroute) return "маршрут неизвестен";

		const { origin, destination } = response.flightroute;
		return `${origin.municipality} (${origin.iata_code}) → ${destination.municipality} (${destination.iata_code})`;
	} catch {
		return "маршрут неизвестен";
	}
}

// Поиск города по названию. Погоде и самолётам нужны его координаты
async function findPlace(city: string) {
	const query = new URLSearchParams({ name: city, count: "1", language: "ru" });
	const { results } = await getJson<Geocoding>(
		`https://geocoding-api.open-meteo.com/v1/search?${query}`,
	);
	return results?.[0];
}

// Погода в любом городе. Если такого города нет, возвращает null
async function cityWeatherText(city: string): Promise<string | null> {
	const place = await findPlace(city);
	if (!place) return null;

	const { current } = await getJson<Weather>(
		`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,wind_speed_10m`,
	);
	return `🌤 ${place.name}: сейчас ${current.temperature_2m} °C\n💨 Ветер ${current.wind_speed_10m} км/ч`;
}

// Кросс-курс USD → TRY через KZT. Нужны оба курса, поэтому Promise.all.
async function ratesText(): Promise<string> {
	const [usdKzt, tryKzt] = await Promise.all([
		getCurrency("USD", "KZT"),
		getCurrency("TRY", "KZT"),
	]);
	return (
		`💵 1 ${usdKzt.base} = ${usdKzt.rate} ${usdKzt.quote}\n` +
		`🇹🇷 1 ${tryKzt.base} = ${tryKzt.rate} ${tryKzt.quote}\n` +
		`🔁 Кросс-курс через KZT: 1 USD = ${(usdKzt.rate / tryKzt.rate).toFixed(4)} TRY`
	);
}

// Какими словами можно назвать валюту
const CURRENCY_WORDS = new Map(
	Object.entries({
		USD: ["usd", "доллар", "доллары", "бакс", "$"],
		EUR: ["eur", "евро", "€"],
		RUB: ["rub", "рубль", "рубли", "₽"],
		KZT: ["kzt", "тенге", "₸"],
		TRY: ["try", "лира", "лиры"],
		CNY: ["cny", "юань", "юани"],
		GBP: ["gbp", "фунт", "фунты", "£"],
		JPY: ["jpy", "иена", "йена"],
		KGS: ["kgs", "сом"],
		UZS: ["uzs", "сум"],
		AED: ["aed", "дирхам"],
		CHF: ["chf", "франк"],
	}).flatMap(([code, words]) => words.map((word) => [word, code] as const)),
);

// "евро" -> ["EUR"], "usd rub" -> ["USD", "RUB"], "Астана" -> null
function findCurrencies(text: string): string[] | null {
	const words = text.toLowerCase().split(/[\s/]+/);
	if (words.length > 2) return null;

	const codes: string[] = [];
	for (const word of words) {
		const code = CURRENCY_WORDS.get(word);
		if (!code) return null;
		codes.push(code);
	}
	return codes;
}

// Одна валюта — курс к тенге, две — курс первой ко второй
async function currencyText([first = "USD", second = "KZT"]: string[]): Promise<string> {
	// Для самого тенге показываем, сколько тенге стоит доллар
	const base = first === second ? "USD" : first;
	const { rate } = await getCurrency(base, second);
	return `💱 1 ${base} = ${rate} ${second}`;
}

// Обычное сообщение без команды: это валюта или город
async function plainText(chatId: number, text: string): Promise<string> {
	if (text.toLowerCase() === "привет") return await helpText(chatId);

	const currencies = findCurrencies(text);
	if (currencies) return await currencyText(currencies);

	return (
		(await cityWeatherText(text)) ??
		`Не нашёл «${text}». Напиши название города или валюты, например: Астана или евро`
	);
}

const HELP_TEXT =
	"Я умею:\nНапиши город (Астана) — покажу погоду\nНапиши валюту (доллар, EUR, usd rub) — покажу курс\n/name Айдос — запомнить твоё имя\n/city Астана — запомнить твой город\n/weather — погода в твоём городе\n/planes — самолёты над твоим городом (или /planes Алматы)\n/rates — курсы доллара и лиры к тенге и кросс-курс";

async function helpText(chatId: number): Promise<string> {
	const { name } = await readSettings(chatId);
	return `Привет${name ? `, ${name}` : ""}! ${HELP_TEXT}`;
}

async function replyText(chatId: number, text: string): Promise<string> {
	// "/city@my_bot Нью Йорк" -> команда "/city", аргумент "Нью Йорк"
	const [first = "", ...rest] = text.trim().split(/\s+/);
	const command = first.split("@")[0];

	try {
		if (command === "/city") return await cityText(chatId, rest.join(" "));
		if (command === "/name") return await nameText(chatId, rest.join(" "));
		if (command === "/weather") return await weatherText(chatId);
		if (command === "/planes") return await planesText(chatId, rest.join(" "));
		if (command === "/rates") return await ratesText();
		if (command.startsWith("/")) return await helpText(chatId);
		return await plainText(chatId, text.trim());
	} catch (error) {
		console.error("Ошибка команды", command, error instanceof Error ? error.message : error);
		return "⚠️ Что-то пошло не так, попробуй ещё раз позже";
	}
}

// ---------- Telegram API ----------
async function sendMessage(chatId: number, text: string): Promise<void> {
	// В адресе есть токен, поэтому сам адрес в лог не пишем
	const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chat_id: chatId, text }),
	});
	if (!response.ok) {
		console.error("Telegram sendMessage: статус", response.status);
	}
}

async function handleMessage(chatId: number, text: string): Promise<void> {
	await sendMessage(chatId, await replyText(chatId, text));
}

// ---------- Webhook ----------
export default {
	async fetch(request, _env, ctx) {
		if (new URL(request.url).pathname !== "/Telegram") {
			return new Response("Not found", { status: 404 });
		}
		if (request.method !== "POST") {
			return new Response("Method not allowed", { status: 405 });
		}
		// Защита: Telegram присылает в заголовке секрет, заданный при setWebhook
		const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
		if (!env.WEBHOOK_SECRET || secret !== (await webhookSecret())) {
			return new Response("Forbidden", { status: 403 });
		}

		let update: TelegramUpdate | null;
		try {
			update = await request.json();
		} catch {
			return new Response("Bad request", { status: 400 });
		}

		const message = update?.message;
		if (message?.text) {
			// Сразу отвечаем Telegram «принято», а сообщение обрабатываем следом
			ctx.waitUntil(
				handleMessage(message.chat.id, message.text).catch((error) => {
					console.error("Ошибка:", error instanceof Error ? error.name : "неизвестная");
				}),
			);
		}
		return new Response("ok");
	},
} satisfies ExportedHandler;
