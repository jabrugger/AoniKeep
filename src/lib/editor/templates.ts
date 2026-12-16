export interface BuiltinTemplate {
	id: string;
	name: string;
	icon: string;
	titleTemplate: string;
	bodyTemplate: string;
	tags: string[];
}

export const TEMPLATE_TAG = 'plantilla';
export const INBOX_NOTE_TITLE = 'Bandeja de entrada';

const WEEKDAYS_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

/**
 * Expands simple date/time placeholders inside template titles and bodies:
 * `{{fecha}}` (YYYY-MM-DD), `{{fecha_larga}}` (DD/MM/YYYY), `{{hora}}` (HH:mm),
 * `{{dia}}` (weekday in Spanish), `{{anio}}` (YYYY).
 */
export function expandTemplateVariables(input: string, now: Date = new Date()): string {
	if (!input || !input.includes('{{')) return input;
	const yyyy = String(now.getFullYear());
	const mm = pad2(now.getMonth() + 1);
	const dd = pad2(now.getDate());
	const hh = pad2(now.getHours());
	const min = pad2(now.getMinutes());
	const fecha = `${yyyy}-${mm}-${dd}`;
	const fechaLarga = `${dd}/${mm}/${yyyy}`;
	const hora = `${hh}:${min}`;
	const dia = WEEKDAYS_ES[now.getDay()];

	return input
		.replaceAll('{{fecha}}', fecha)
		.replaceAll('{{fecha_larga}}', fechaLarga)
		.replaceAll('{{hora}}', hora)
		.replaceAll('{{dia}}', dia)
		.replaceAll('{{anio}}', yyyy);
}

export function formatQuickCaptureEntry(input: {
	text: string;
	url?: string;
	now?: Date;
}): string {
	const now = input.now ?? new Date();
	const stamp = `${pad2(now.getDate())}/${pad2(now.getMonth() + 1)}/${now.getFullYear()} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
	const lines: string[] = [`### ${stamp}`];
	const cleanText = input.text.trim();
	if (cleanText) lines.push(cleanText);
	const cleanUrl = input.url?.trim();
	if (cleanUrl) lines.push(`[${cleanUrl}](${cleanUrl})`);
	return lines.join('\n\n');
}

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
	{
		id: 'builtin-meeting',
		name: 'Minuta de reunión',
		icon: '📋',
		titleTemplate: 'Minuta — {{fecha}}',
		tags: ['reunion'],
		bodyTemplate: `# Minuta de reunión ({{fecha_larga}} {{hora}})

**Participantes:** 

## Temas tratados
- 

## Acuerdos y decisiones
- 

## Próximos pasos
- [ ] `,
	},
	{
		id: 'builtin-checklist',
		name: 'Checklist / Tareas',
		icon: '☑️',
		titleTemplate: 'Checklist — {{fecha}}',
		tags: ['tareas'],
		bodyTemplate: `# Checklist ({{fecha_larga}})

- [ ] Pendiente 1
- [ ] Pendiente 2
- [ ] Pendiente 3`,
	},
	{
		id: 'builtin-journal',
		name: 'Bitácora diaria',
		icon: '📓',
		titleTemplate: '{{dia}} {{fecha}}',
		tags: ['diario'],
		bodyTemplate: `# {{dia}} {{fecha_larga}}

## Prioridades del día
- [ ] 

## Notas rápidas
- 

## Cierre del día
`,
	},
	{
		id: 'builtin-runbook',
		name: 'Runbook / Procedimiento',
		icon: '💻',
		titleTemplate: 'Runbook — ',
		tags: ['tecnico'],
		bodyTemplate: `# Procedimiento

## Contexto


## Pasos
1. 

\`\`\`bash
# Comandos aquí
\`\`\`

## Verificación y rollback
- `,
	},
];
