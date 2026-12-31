import type { ScanResult } from "../scan.js";

export const number = (n: number): string => n.toLocaleString("en-US");

export function percent(part: number, total: number): string {
  if (part === 0 || total === 0) return "0%";
  const rounded = Math.round((part / total) * 100);
  return rounded === 0 ? "<1%" : `${rounded}%`;
}

export const count = (n: number, noun: string): string => `${number(n)} ${noun}${n === 1 ? "" : "s"}`;

export function windowLabel(window: ScanResult["window"]): string {
  if (window.days === null) return "all time";
  return window.days === 1 ? "last day" : `last ${window.days} days`;
}

/** One line without control characters, cut to `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/ {2,}/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}
