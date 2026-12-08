import { readFileSync } from 'node:fs';
import { z } from 'zod';
const names = ['page-bg', 'text', 'surface', 'raised', 'muted', 'border', 'primary', 'on-primary', 'input-bg', 'input-border', 'secondary-bg', 'secondary-text', 'card-text', 'card-border', 'energy-bg', 'protein-bg', 'meals-bg', 'weight7-bg', 'weight28-bg', 'lavender-bg', 'mint-bg', 'success-bg', 'success-text', 'error-bg', 'error-text', 'mark-bg', 'mark-text'] as const;
const palette = z.strictObject(Object.fromEntries(names.map(name => [name, z.string().regex(/^#[0-9a-f]{6}$/)])) as Record<typeof names[number], z.ZodString>);
const registrySchema = z.strictObject({ version: z.literal(1), light: palette, dark: palette });
export function themeRegistry() {
    return registrySchema.parse(JSON.parse(readFileSync('apps/appearance/themes.json', 'utf8')));
}
export function themeStyles() {
    const registry = themeRegistry();
    return (['light', 'dark'] as const).map(mode => {
        const selector = mode === 'light' ? ':root' : 'html[data-theme="dark"]';
        return selector + '{color-scheme:' + mode + ';' + names.map(name => '--' + name + ':' + registry[mode][name] + ';').join('') + '}';
    }).join('\n');
}
export function contrast(a: string, b: string) {
    function luminance(color: string) {
        const channels = [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16) / 255)
            .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
    }
    const first = luminance(a), second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
