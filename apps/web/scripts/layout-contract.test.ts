import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('workspace layout contract', () => {
	it('uses component width rather than viewport width for docked AI rails', () => {
		const appStyles = readFileSync(join(webRoot, 'src/styles.css'), 'utf8');
		const noteStyles = readFileSync(join(webRoot, 'src/styles/notes.css'), 'utf8');

		expect(appStyles).toContain('container-name: calendar-workspace');
		expect(noteStyles).toContain('container-name: note-workspace');
		expect(appStyles).not.toMatch(/calendar-ai[^}]*32vw/s);
		expect(noteStyles).not.toMatch(/note-ai[^}]*32vw/s);
	});

	it('switches medium calendars to an overlay rail and a two-row toolbar', () => {
		const calendarStyles = readFileSync(join(webRoot, 'src/styles/calendar.css'), 'utf8');

		expect(calendarStyles).toContain('@container calendar-workspace (max-width: 1080px)');
		expect(calendarStyles).toContain('@container calendar-workspace (max-width: 980px)');
		expect(calendarStyles).toContain('grid-template-rows: minmax(38px, auto) 36px');
		expect(calendarStyles).toContain('margin-right: 0');
	});
});
