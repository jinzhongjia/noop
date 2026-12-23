// A User-Agent as a person would name the device: "Chrome 159 · macOS", "Safari 26 · iPhone". Security alerts show
// this and keep the raw string beside it; an agent nobody recognises stays as it came, cut short.

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\/(\d+)/, "Edge"],
  [/\bOPR\/(\d+)/, "Opera"],
  [/\bFirefox\/(\d+)|\bFxiOS\/(\d+)/, "Firefox"],
  [/\bCriOS\/(\d+)/, "Chrome"],
  [/\bChrome\/(\d+)/, "Chrome"],
  [/\bVersion\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari\//, "Safari"],
];

function osOf(ua: string): string {
  if (/\biPad\b/.test(ua)) return "iPad";
  if (/\biPhone\b/.test(ua)) return "iPhone";
  if (/\bAndroid\b/.test(ua)) return "Android";
  if (/\bWindows\b/.test(ua)) return "Windows";
  if (/\bCrOS\b/.test(ua)) return "ChromeOS";
  if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) return "macOS";
  if (/\bLinux\b/.test(ua)) return "Linux";
  return "";
}

export function deviceOf(ua: string): string {
  const raw = ua.trim();
  if (!raw) return "";
  const os = osOf(raw);
  for (const [re, name] of BROWSERS) {
    const m = raw.match(re);
    if (m) return [`${name} ${m[1] ?? m[2]}`, os].filter(Boolean).join(" · ");
  }
  const app = raw.match(/^([A-Za-z][\w.-]*)\/([\d.]+)/); // a native client or a tool: "noop/1.3.4", "curl/8.7.1"
  if (app && !/^Mozilla$/i.test(app[1])) return [`${app[1]} ${app[2]}`, os].filter(Boolean).join(" · ");
  return os || raw.slice(0, 60);
}
