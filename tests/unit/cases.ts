// Reads the shared cases that the Android app keeps a copy of (`weather-rain-cases.json`, `warnings-cases.json`, `radar-cases.json`). A
// string that begins with `@` stands for a value under the file's `named`, `@section.name`, which may hold more of them.
import { readFileSync } from 'node:fs';

export function readCases<T>(path: string): T {
    const { named = {}, ...groups } = JSON.parse(readFileSync(path, 'utf8')) as {
        named?: Record<string, Record<string, unknown>>;
    };
    const resolve = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(resolve);
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, resolve(one)]));
        }
        if (typeof value !== 'string' || !value.startsWith('@')) return value;
        const [section, name] = value.slice(1).split('.') as [string, string];
        const found = named[section]?.[name];
        // A name that is misspelt must not pass as a missing value.
        if (found === undefined) throw new Error(`${path} has nothing named ${value}`);
        return resolve(found);
    };
    return resolve(groups) as T;
}
