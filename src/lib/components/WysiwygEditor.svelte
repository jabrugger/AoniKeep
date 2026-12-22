<script lang="ts">
	import { onMount } from 'svelte';
	import {
		Editor,
		defaultValueCtx,
		editorViewCtx,
		editorViewOptionsCtx,
		remarkStringifyOptionsCtx,
		rootCtx,
		serializerCtx,
		type CmdKey,
	} from '@milkdown/kit/core';
	import {
		commonmark,
		createCodeBlockCommand,
		insertHrCommand,
		toggleEmphasisCommand,
		toggleInlineCodeCommand,
		toggleStrongCommand,
		wrapInBlockquoteCommand,
		wrapInBulletListCommand,
		wrapInHeadingCommand,
		wrapInOrderedListCommand,
	} from '@milkdown/kit/preset/commonmark';
	import {
		gfm,
		insertTableCommand,
		toggleStrikethroughCommand,
	} from '@milkdown/kit/preset/gfm';
	import { clipboard } from '@milkdown/kit/plugin/clipboard';
	import { cursor } from '@milkdown/kit/plugin/cursor';
	import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history';
	import { trailing } from '@milkdown/kit/plugin/trailing';
	import { callCommand, getMarkdown, insert, replaceAll } from '@milkdown/kit/utils';
	import {
		addColumnAfter,
		addColumnBefore,
		addRowAfter,
		addRowBefore,
		deleteColumn,
		deleteRow,
		deleteTable,
		isInTable,
	} from '@milkdown/prose/tables';
	import type { EditorView } from '@milkdown/prose/view';

	import '@milkdown/prose/view/style/prosemirror.css';
	import '@milkdown/prose/tables/style/tables.css';

	import { codeBlockPlugin } from '../editor/codeHighlight.js';
	import { optimizeImageFile } from '../editor/imageOptimize.js';
	import {
		allMatches,
		clearTransaction,
		currentMatch,
		findPlugin,
		findStatus,
		replaceAllMatches,
		replaceMatch,
		searchTransaction,
		stepTransaction,
		type FindStatus,
	} from '../editor/documentFind.js';
	import {
		isSafeExternalUrl,
		makeAttachmentLink,
		makeNodeLink,
		parseAttachmentLink,
		parseNodeLink,
	} from '../editor/links.js';
	import type { AttachmentMeta, NodeMeta } from '../types.js';
	import FindBar from './FindBar.svelte';

	interface Props {
		nodeId: string;
		value: string;
		readOnly?: boolean;
		onchange: (content: string) => void;
		onopennode: (targetNodeId: string) => void;
		onrequestnodelink: () => Promise<NodeMeta | null>;
		onuploadfile: (file: File) => Promise<AttachmentMeta | null>;
		onresolveattachment: (attachmentId: string) => Promise<string | null>;
		onopenattachment?: (attachmentId: string) => Promise<void> | void;
	}

	let {
		nodeId,
		value,
		readOnly = false,
		onchange,
		onopennode,
		onrequestnodelink,
		onuploadfile,
		onresolveattachment,
		onopenattachment,
	}: Props = $props();

	let container = $state<HTMLDivElement>();
	let imageInput = $state<HTMLInputElement>();
	let fileInput = $state<HTMLInputElement>();
	let findBar = $state<{ focus: () => void }>();
	// Keep Milkdown Editor out of Svelte 5 deep $state proxy to preserve ProseMirror object identity.
	let editor: Editor | null = null;
	let editorReady = $state(false);
	let activeTools = $state<Set<string>>(new Set());
	let inTable = $state(false);
	let compressImages = $state(
		typeof localStorage !== 'undefined'
			? localStorage.getItem('aonikeep-compress-images-v1') !== '0'
			: true,
	);

	function toggleCompressImages() {
		compressImages = !compressImages;
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem('aonikeep-compress-images-v1', compressImages ? '1' : '0');
		}
	}

	function runTableCommand(
		cmd: (state: EditorView['state'], dispatch?: EditorView['dispatch']) => boolean,
	) {
		if (readOnly) return;
		withView((view) => {
			cmd(view.state, view.dispatch);
			view.focus();
		});
	}

	let findOpen = $state(false);
	let showReplace = $state(false);
	let query = $state('');
	let replacement = $state('');
	let matchCase = $state(false);
	let wholeWord = $state(false);
	let useRegex = $state(false);
	let status = $state<FindStatus>({ total: 0, current: 0 });

	const handlers = {
		onchange: (_content: string) => {},
		readOnly: false,
		onresolveattachment: (_id: string): Promise<string | null> => Promise.resolve(null),
	};

	$effect(() => {
		handlers.onchange = onchange;
		handlers.readOnly = readOnly;
		handlers.onresolveattachment = onresolveattachment;
		// Dynamically toggle ProseMirror editable prop when readOnly changes.
		editor?.action((ctx) => {
			const view = ctx.get(editorViewCtx);
			view.setProps({ editable: () => !readOnly });
		});
	});

	let lastEmitted = '';
	let lastNodeId = '';
	let changed = false;

	function computeActiveTools(state: EditorView['state']): Set<string> {
		const active = new Set<string>();
		const sel = state.selection;
		const { from, to, empty } = sel;
		const anchorPos = sel.$from;
		const markMap: [string, string][] = [
			['strong', 'bold'],
			['emphasis', 'italic'],
			['strike_through', 'strikethrough'],
			['inlineCode', 'inline-code'],
		];
		const activeMarks = empty ? (state.storedMarks ?? anchorPos.marks()) : null;
		for (const [markName, toolId] of markMap) {
			const markType = state.schema.marks[markName];
			if (!markType) continue;
			const has = activeMarks
				? activeMarks.some((m) => m.type === markType)
				: state.doc.rangeHasMark(from, to, markType);
			if (has) active.add(toolId);
		}
		for (let d = anchorPos.depth; d >= 1; d--) {
			const node = anchorPos.node(d);
			const name = node.type.name;
			if (name === 'heading') {
				const level = node.attrs?.level;
				if (level === 1 || level === 2 || level === 3) active.add(`heading-${level}`);
			} else if (name === 'blockquote') {
				active.add('quote');
			} else if (name === 'code_block') {
				active.add('code-block');
			} else if (name === 'bullet_list') {
				active.add('bullet-list');
			} else if (name === 'ordered_list') {
				active.add('numbered-list');
			}
		}
		return active;
	}

	/**
	 * Hydrates `<img src="aonikeep://attachment/<id>">` elements in the DOM
	 * using decrypted in-memory Object URLs while keeping the ProseMirror model
	 * pointing to the encrypted `aonikeep://attachment/<id>` URI.
	 */
	function hydrateEncryptedImages() {
		if (!container) return;
		const imgs = container.querySelectorAll<HTMLImageElement>('img');
		for (const img of imgs) {
			const rawAttr = img.getAttribute('src');
			const attId = parseAttachmentLink(rawAttr);
			if (!attId) continue;
			if (img.dataset.hydratedId === attId) continue;
			img.dataset.hydratedId = attId;
			void handlers.onresolveattachment(attId).then((objectUrl) => {
				if (objectUrl && img.isConnected) {
					img.src = objectUrl;
				}
			});
		}
	}

	onMount(() => {
		lastEmitted = value;
		lastNodeId = nodeId;
		let destroyed = false;

		void Editor.make()
			.config((ctx) => {
				ctx.set(rootCtx, container);
				ctx.set(defaultValueCtx, value);
				ctx.update(remarkStringifyOptionsCtx, (prev) => ({
					...prev,
					bullet: '-' as const,
					emphasis: '*' as const,
					strong: '*' as const,
					fence: '`' as const,
					rule: '-' as const,
					ruleRepetition: 3,
					ruleSpaces: false,
				}));
				ctx.update(editorViewOptionsCtx, (prev) => ({
					...prev,
					editable: () => !handlers.readOnly,
					dispatchTransaction(this: EditorView, tr) {
						const next = this.state.apply(tr);
						this.updateState(next);
						status = findStatus(next);
						activeTools = computeActiveTools(next);
						inTable = isInTable(next);
						if (tr.docChanged) {
							changed = true;
							const serialized = ctx.get(serializerCtx)(next.doc);
							lastEmitted = serialized;
							handlers.onchange(serialized);
							queueMicrotask(hydrateEncryptedImages);
						}
					},
				}));
			})
			.use(commonmark)
			.use(gfm)
			.use(history)
			.use(clipboard)
			.use(cursor)
			.use(trailing)
			.use(findPlugin)
			.use(codeBlockPlugin)
			.create()
			.then((created) => {
				if (destroyed) {
					void created.destroy();
					return;
				}
				editor = created;
				editorReady = true;
				queueMicrotask(hydrateEncryptedImages);
			});

		return () => {
			destroyed = true;
			const current = editor;
			if (!current) return;
			if (changed) {
				const serialized = current.action(getMarkdown());
				if (serialized !== lastEmitted) handlers.onchange(serialized);
			}
			void current.destroy();
		};
	});

	// Re-seed the single living editor instance when switching nodes or loading external content.
	$effect(() => {
		if (!editorReady || !editor) return;
		const current = editor;
		const switchingNode = nodeId !== lastNodeId;
		if (!switchingNode && value === lastEmitted) return;
		lastNodeId = nodeId;
		lastEmitted = value;
		changed = false;
		current.action(replaceAll(value, true));
		queueMicrotask(hydrateEncryptedImages);
	});

	function runCmd<T>(command: { key: CmdKey<T> }, payload?: T) {
		if (readOnly || !editor) return;
		editor.action(callCommand(command.key, payload));
	}

	function focus() {
		editor?.action((ctx) => ctx.get(editorViewCtx).focus());
	}

	function withView(action: (view: EditorView) => void) {
		editor?.action((ctx) => action(ctx.get(editorViewCtx)));
	}

	const findOptions = () => ({ query, matchCase, wholeWord, useRegex });

	function runFind() {
		withView((view) => view.dispatch(searchTransaction(view.state, findOptions())));
	}

	function step(direction: 1 | -1) {
		withView((view) => {
			const tr = stepTransaction(view.state, direction);
			if (tr) view.dispatch(tr);
		});
	}

	function replaceCurrent() {
		if (readOnly) return;
		withView((view) => {
			const match = currentMatch(view.state);
			if (!match) return;
			view.dispatch(replaceMatch(view.state, match, replacement));
			view.dispatch(searchTransaction(view.state, findOptions()));
		});
	}

	function replaceEvery() {
		if (readOnly) return;
		withView((view) =>
			view.dispatch(replaceAllMatches(view.state, allMatches(view.state), replacement)),
		);
	}

	export function openFind(
		withReplace = false,
		preset?: { query: string; matchCase?: boolean; wholeWord?: boolean; useRegex?: boolean },
	) {
		if (preset) {
			query = preset.query;
			if (preset.matchCase !== undefined) matchCase = preset.matchCase;
			if (preset.wholeWord !== undefined) wholeWord = preset.wholeWord;
			if (preset.useRegex !== undefined) useRegex = preset.useRegex;
		} else {
			withView((view) => {
				const { from, to } = view.state.selection;
				const selected = view.state.doc.textBetween(from, to, '\n');
				if (selected && !selected.includes('\n')) query = selected;
			});
		}
		findOpen = true;
		if (withReplace) showReplace = true;
		queueMicrotask(() => {
			runFind();
			findBar?.focus();
		});
	}

	export function scrollToHeading(headingIndex: number) {
		withView((view) => {
			const headings = view.dom.querySelectorAll<HTMLElement>('h1, h2, h3, h4');
			const target = headings[headingIndex];
			if (!target) return;
			target.scrollIntoView({ behavior: 'smooth', block: 'center' });
		});
	}

	function closeFind() {
		findOpen = false;
		withView((view) => view.dispatch(clearTransaction(view.state)));
		focus();
	}

	function onRootKeyDown(e: KeyboardEvent) {
		const mod = e.ctrlKey || e.metaKey;
		if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			openFind(false);
		} else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'h') {
			e.preventDefault();
			openFind(true);
		} else if (findOpen && e.key === 'F3') {
			e.preventDefault();
			step(e.shiftKey ? -1 : 1);
		} else if (findOpen && e.key === 'Escape') {
			e.preventDefault();
			closeFind();
		}
	}

	function insertChecklist() {
		if (readOnly || !editor) return;
		editor.action(insert('\n- [ ] Tarea\n'));
		focus();
	}

	function insertExternalLink() {
		if (readOnly || !editor) return;
		const selected = editor.action((ctx) => {
			const view = ctx.get(editorViewCtx);
			const { from, to } = view.state.selection;
			return view.state.doc.textBetween(from, to);
		});
		const url = window.prompt('URL del enlace (https://…):', 'https://');
		if (!url || !isSafeExternalUrl(url)) return;
		editor.action(insert(`[${selected || url.trim()}](${url.trim()})`));
		focus();
	}

	async function insertNodeLink() {
		if (readOnly || !editor) return;
		const target = await onrequestnodelink();
		if (!target) return;
		const selected = editor.action((ctx) => {
			const view = ctx.get(editorViewCtx);
			const { from, to } = view.state.selection;
			return view.state.doc.textBetween(from, to);
		});
		const label = selected || target.title || 'Sin título';
		editor.action(insert(`[${label}](${makeNodeLink(target.id)})`));
		focus();
	}

	async function handleFileUpload(file: File, asImage: boolean) {
		if (readOnly || !editor) return;
		const isImg = asImage || file.type.startsWith('image/');
		const fileToUpload = isImg && compressImages ? await optimizeImageFile(file) : file;
		const att = await onuploadfile(fileToUpload);
		if (!att) return;
		const uri = makeAttachmentLink(att.id);
		if (isImg) {
			editor.action(insert(`![${att.name}](${uri})`));
		} else {
			editor.action(insert(`[📎 ${att.name}](${uri})`));
		}
		queueMicrotask(hydrateEncryptedImages);
		focus();
	}

	function onImageInputChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) void handleFileUpload(file, true);
	}

	function onFileInputChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) void handleFileUpload(file, false);
	}

	function onSurfacePaste(e: ClipboardEvent) {
		if (readOnly) return;
		const items = e.clipboardData?.items;
		if (!items) return;
		for (const item of items) {
			if (item.kind === 'file' && item.type.startsWith('image/')) {
				const file = item.getAsFile();
				if (file) {
					e.preventDefault();
					void handleFileUpload(file, true);
					return;
				}
			}
		}
	}

	function onSurfaceDrop(e: DragEvent) {
		if (readOnly) return;
		const files = e.dataTransfer?.files;
		if (!files || files.length === 0) return;
		e.preventDefault();
		for (const file of Array.from(files)) {
			void handleFileUpload(file, file.type.startsWith('image/'));
		}
	}

	function onSurfaceClick(e: MouseEvent) {
		const target = e.target as HTMLElement | null;
		const anchor = target?.closest('a');
		if (!anchor) return;
		const href = anchor.getAttribute('href');
		// Always prevent default navigation on anchor clicks inside the editor so unsafe schemes (e.g. javascript:) can never execute.
		e.preventDefault();
		if (!href) return;

		const targetNodeId = parseNodeLink(href);
		if (targetNodeId) {
			onopennode(targetNodeId);
			return;
		}

		const attId = parseAttachmentLink(href);
		if (attId) {
			if (onopenattachment) {
				void onopenattachment(attId);
			} else {
				void onresolveattachment(attId).then((url) => {
					if (!url) return;
					const dl = document.createElement('a');
					dl.href = url;
					dl.download = 'adjunto';
					dl.rel = 'noopener noreferrer';
					dl.click();
				});
			}
			return;
		}

		if ((e.ctrlKey || e.metaKey || readOnly) && isSafeExternalUrl(href)) {
			window.open(href, '_blank', 'noopener,noreferrer');
		}
	}

	const toolGroups = [
		[
			{ id: 'undo', label: 'Deshacer', toggle: false, run: () => runCmd(undoCommand) },
			{ id: 'redo', label: 'Rehacer', toggle: false, run: () => runCmd(redoCommand) },
		],
		[
			{ id: 'heading-1', label: 'Título 1', toggle: true, run: () => runCmd(wrapInHeadingCommand, 1) },
			{ id: 'heading-2', label: 'Título 2', toggle: true, run: () => runCmd(wrapInHeadingCommand, 2) },
			{ id: 'heading-3', label: 'Título 3', toggle: true, run: () => runCmd(wrapInHeadingCommand, 3) },
		],
		[
			{ id: 'bold', label: 'Negrita', toggle: true, run: () => runCmd(toggleStrongCommand) },
			{ id: 'italic', label: 'Cursiva', toggle: true, run: () => runCmd(toggleEmphasisCommand) },
			{ id: 'strikethrough', label: 'Tachado', toggle: true, run: () => runCmd(toggleStrikethroughCommand) },
			{ id: 'inline-code', label: 'Código en línea', toggle: true, run: () => runCmd(toggleInlineCodeCommand) },
		],
		[
			{ id: 'bullet-list', label: 'Lista', toggle: true, run: () => runCmd(wrapInBulletListCommand) },
			{ id: 'numbered-list', label: 'Lista numerada', toggle: true, run: () => runCmd(wrapInOrderedListCommand) },
			{ id: 'checklist', label: 'Checklist', toggle: false, run: insertChecklist },
			{ id: 'quote', label: 'Cita', toggle: true, run: () => runCmd(wrapInBlockquoteCommand) },
			{ id: 'code-block', label: 'Bloque de código', toggle: true, run: () => runCmd(createCodeBlockCommand) },
		],
		[
			{ id: 'link', label: 'Enlace web', toggle: false, run: insertExternalLink },
			{ id: 'node-link', label: 'Enlazar a otra nota', toggle: false, run: () => void insertNodeLink() },
			{ id: 'image', label: 'Insertar imagen cifrada', toggle: false, run: () => imageInput?.click() },
			{ id: 'attach', label: 'Adjuntar archivo cifrado', toggle: false, run: () => fileInput?.click() },
			{ id: 'table', label: 'Insertar tabla', toggle: false, run: () => runCmd(insertTableCommand, { row: 3, col: 3 }) },
			{ id: 'hr', label: 'Línea horizontal', toggle: false, run: () => runCmd(insertHrCommand) },
		],
	] as const;
</script>

<div class="wysiwyg-root" class:readonly={readOnly} role="presentation" onkeydown={onRootKeyDown}>
	<div class="wysiwyg-toolbar" role="toolbar" aria-label="Herramientas de formato">
		<div class="wysiwyg-tools">
			{#each toolGroups as group, groupIndex (groupIndex)}
				{#if groupIndex > 0}
					<span class="wysiwyg-sep" aria-hidden="true"></span>
				{/if}
				{#each group as tool (tool.id)}
					<button
						type="button"
						class="wysiwyg-btn"
						class:active={activeTools.has(tool.id)}
						disabled={readOnly}
						aria-label={tool.label}
						aria-pressed={tool.toggle ? activeTools.has(tool.id) : undefined}
						title={tool.label}
						onmousedown={(e) => e.preventDefault()}
						onclick={tool.run}>
						{@render renderToolIcon(tool.id)}
					</button>
				{/each}
			{/each}
			<span class="wysiwyg-sep" aria-hidden="true"></span>
			<button
				type="button"
				class="wysiwyg-btn"
				class:active={compressImages}
				aria-label="Comprimir imágenes grandes al pegar o subir"
				aria-pressed={compressImages}
				title={compressImages
					? 'Compresión automática de imágenes activa (WebP ≤ 1920 px)'
					: 'Compresión automática de imágenes desactivada (original sin cambios)'}
				onmousedown={(e) => e.preventDefault()}
				onclick={toggleCompressImages}>
				🗜️
			</button>
			<button
				type="button"
				class="wysiwyg-btn"
				class:active={findOpen}
				aria-label="Buscar en esta nota (Ctrl+F)"
				title="Buscar en esta nota (Ctrl+F)"
				onmousedown={(e) => e.preventDefault()}
				onclick={() => openFind(false)}>
				🔍
			</button>
		</div>
	</div>

	{#if inTable && !readOnly}
		<div class="table-context-bar" role="toolbar" aria-label="Acciones de tabla">
			<span class="table-label">Tabla:</span>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(addRowBefore)}>+ Fila ↑</button>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(addRowAfter)}>+ Fila ↓</button>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(deleteRow)}>− Fila</button>
			<span class="wysiwyg-sep" aria-hidden="true"></span>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(addColumnBefore)}>+ Col ←</button>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(addColumnAfter)}>+ Col →</button>
			<button type="button" class="tbl-btn" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(deleteColumn)}>− Col</button>
			<span class="wysiwyg-sep" aria-hidden="true"></span>
			<button type="button" class="tbl-btn danger" onmousedown={(e) => e.preventDefault()} onclick={() => runTableCommand(deleteTable)}>🗑 Tabla</button>
		</div>
	{/if}

	{#if findOpen}
		<FindBar
			bind:this={findBar}
			bind:query
			bind:replacement
			bind:matchCase
			bind:wholeWord
			bind:useRegex
			bind:showReplace
			{readOnly}
			{status}
			onchange={runFind}
			onnext={() => step(1)}
			onprevious={() => step(-1)}
			onreplace={replaceCurrent}
			onreplaceall={replaceEvery}
			onclose={closeFind} />
	{/if}

	<input
		bind:this={imageInput}
		type="file"
		accept="image/*"
		class="hidden-input"
		onchange={onImageInputChange} />
	<input
		bind:this={fileInput}
		type="file"
		class="hidden-input"
		onchange={onFileInputChange} />

	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="wysiwyg-surface"
		bind:this={container}
		onclick={onSurfaceClick}
		onpaste={onSurfacePaste}
		ondrop={onSurfaceDrop}></div>
</div>

{#snippet renderToolIcon(id: string)}
	{#if id === 'undo'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>
	{:else if id === 'redo'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/></svg>
	{:else if id === 'bold'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 12h9a4 4 0 0 0 0-8H6v8Zm0 0h10a4 4 0 0 1 0 8H6v-8Z"/></svg>
	{:else if id === 'italic'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/></svg>
	{:else if id === 'strikethrough'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/></svg>
	{:else if id === 'inline-code'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
	{:else if id === 'code-block'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="m10 10-2 2 2 2"/><path d="m14 10 2 2-2 2"/></svg>
	{:else if id === 'quote'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M4.5 6H10v6.5C10 16 7.5 18 4 18v-2.5c2 0 3.5-1 3.5-3H4.5V6zM14.5 6H20v6.5C20 16 17.5 18 14 18v-2.5c2 0 3.5-1 3.5-3h-3V6z"/></svg>
	{:else if id === 'heading-1' || id === 'heading-2' || id === 'heading-3'}
		<svg width="15" height="15" viewBox="0 0 24 24"><text x="2" y="15" font-family="system-ui, sans-serif" font-weight="700" font-size="12" fill="currentColor">H</text><text x="12" y="17" font-family="system-ui, sans-serif" font-weight="700" font-size="9" fill="currentColor">{id === 'heading-1' ? '1' : id === 'heading-2' ? '2' : '3'}</text></svg>
	{:else if id === 'bullet-list'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><circle cx="3.5" cy="6" r="1.5" fill="currentColor"/><circle cx="3.5" cy="12" r="1.5" fill="currentColor"/><circle cx="3.5" cy="18" r="1.5" fill="currentColor"/></svg>
	{:else if id === 'numbered-list'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="21" y1="6" y2="6"/><line x1="10" x2="21" y1="12" y2="12"/><line x1="10" x2="21" y1="18" y2="18"/><path d="M4 6h1v4"/><path d="M4 10h2"/><path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/></svg>
	{:else if id === 'checklist'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="6" height="6" rx="1"/><path d="m4.5 8 1.2 1.2L8 6.8"/><line x1="12" y1="8" x2="21" y2="8"/><rect x="3" y="14" width="6" height="6" rx="1"/><line x1="12" y1="17" x2="21" y2="17"/></svg>
	{:else if id === 'hr'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" x2="20" y1="12" y2="12"/></svg>
	{:else if id === 'link'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
	{:else if id === 'node-link'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M8.5 8.5 15.5 15.5"/><path d="M18 6v5h-5"/></svg>
	{:else if id === 'image'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
	{:else if id === 'attach'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
	{:else if id === 'table'}
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>
	{/if}
{/snippet}

<style>
	.wysiwyg-root {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
		width: 100%;
		min-width: 0;
	}

	.hidden-input {
		display: none;
	}

	.wysiwyg-toolbar {
		display: flex;
		align-items: center;
		padding: 4px 12px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-app);
		user-select: none;
		flex: 0 0 auto;
	}

	.wysiwyg-tools {
		display: flex;
		align-items: center;
		gap: 2px;
		flex-wrap: wrap;
	}

	.wysiwyg-btn {
		width: 28px;
		height: 28px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		border: 1px solid transparent;
		border-radius: 6px;
		background: transparent;
		color: var(--fg-secondary);
		cursor: pointer;
		padding: 0;
		transition:
			background-color 0.12s,
			color 0.12s,
			border-color 0.12s;
	}

	.wysiwyg-btn:hover:not(:disabled) {
		background: var(--bg-hover);
		color: var(--fg-primary);
		border-color: var(--border-subtle);
	}

	.wysiwyg-btn.active {
		background: var(--bg-selected);
		color: var(--accent);
		border-color: color-mix(in srgb, var(--accent) 35%, transparent);
	}

	.wysiwyg-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	.wysiwyg-sep {
		width: 1px;
		height: 16px;
		background: var(--border-subtle);
		margin: 0 4px;
		flex-shrink: 0;
	}

	.table-context-bar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px;
		padding: 4px 10px;
		border-bottom: 1px solid var(--border-subtle);
		background: color-mix(in srgb, var(--accent) 8%, var(--bg-app));
		font-size: 0.74rem;
		flex: 0 0 auto;
	}

	.table-label {
		font-weight: 600;
		color: var(--fg-secondary);
		margin-right: 2px;
	}

	.tbl-btn {
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		border-radius: 5px;
		padding: 2px 7px;
		font-size: 0.72rem;
		cursor: pointer;
	}

	.tbl-btn:hover {
		background: var(--bg-hover);
	}

	.tbl-btn.danger {
		color: var(--danger, #ef4444);
	}

	.wysiwyg-surface {
		flex: 1;
		overflow-y: auto;
		overflow-x: hidden;
		min-height: 0;
	}

	.wysiwyg-surface :global(.find-match) {
		background: color-mix(in srgb, var(--warning) 30%, transparent);
		border-radius: 2px;
	}

	.wysiwyg-surface :global(.find-match-current) {
		background: color-mix(in srgb, var(--warning) 62%, transparent);
		outline: 1px solid var(--warning);
	}

	.wysiwyg-surface :global(.milkdown) {
		box-sizing: border-box;
		min-height: 100%;
		padding: 12px 4px 48px;
		color: var(--fg-primary);
		font-size: 0.98rem;
		line-height: 1.65;
		outline: none;
	}

	.wysiwyg-surface :global(.ProseMirror) {
		outline: none;
		min-height: 260px;
		caret-color: var(--accent);
	}

	.wysiwyg-surface :global(.milkdown h1),
	.wysiwyg-surface :global(.milkdown h2),
	.wysiwyg-surface :global(.milkdown h3) {
		margin: 1.1em 0 0.5em;
		font-weight: 600;
		line-height: 1.25;
	}

	.wysiwyg-surface :global(.milkdown h1) {
		font-size: 1.75em;
		border-bottom: 1px solid var(--border-subtle);
		padding-bottom: 0.25em;
	}
	.wysiwyg-surface :global(.milkdown h2) {
		font-size: 1.4em;
		border-bottom: 1px solid var(--border-subtle);
		padding-bottom: 0.2em;
	}
	.wysiwyg-surface :global(.milkdown h3) {
		font-size: 1.18em;
	}

	.wysiwyg-surface :global(.milkdown p) {
		margin: 0.55em 0;
	}

	.wysiwyg-surface :global(.milkdown a) {
		color: var(--accent);
		text-decoration: underline;
		cursor: pointer;
	}

	.wysiwyg-surface :global(.milkdown blockquote) {
		margin: 0.8em 0;
		padding: 0.1em 1em;
		color: var(--fg-secondary);
		border-left: 3px solid var(--accent);
	}

	.wysiwyg-surface :global(.milkdown ul),
	.wysiwyg-surface :global(.milkdown ol) {
		padding-left: 1.8em;
		margin: 0.5em 0;
	}

	.wysiwyg-surface :global(.milkdown li) {
		margin: 0.2em 0;
	}

	.wysiwyg-surface :global(.milkdown code) {
		padding: 0.15em 0.4em;
		font-size: 0.9em;
		background: var(--bg-elevated);
		border-radius: 5px;
		font-family: Consolas, 'Cascadia Code', monospace;
	}

	.wysiwyg-surface :global(.milkdown .code-block-wrap) {
		margin: 0.8em 0;
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		overflow: hidden;
		background: var(--bg-sidebar);
	}

	.wysiwyg-surface :global(.milkdown .code-block-bar) {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 5px 10px;
		border-bottom: 1px solid var(--border-subtle);
		background: color-mix(in srgb, var(--bg-elevated) 60%, var(--bg-sidebar));
		user-select: none;
	}

	.wysiwyg-surface :global(.milkdown .code-lang-select) {
		border: 1px solid var(--border-subtle);
		border-radius: 5px;
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.74rem;
		padding: 2px 6px;
		cursor: pointer;
	}

	.wysiwyg-surface :global(.milkdown .code-copy-btn) {
		border: 1px solid var(--border-subtle);
		border-radius: 5px;
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.74rem;
		padding: 2px 8px;
		cursor: pointer;
	}

	.wysiwyg-surface :global(.milkdown .code-copy-btn:hover) {
		background: var(--bg-hover);
	}

	.wysiwyg-surface :global(.milkdown .code-block-wrap pre) {
		margin: 0;
		border: none;
		border-radius: 0;
	}

	.wysiwyg-surface :global(.milkdown pre) {
		margin: 0.8em 0;
		padding: 12px 14px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		overflow-x: auto;
	}

	.wysiwyg-surface :global(.milkdown pre code) {
		padding: 0;
		background: transparent;
		font-size: 0.88em;
		line-height: 1.55;
	}

	.wysiwyg-surface :global(.milkdown .tok-comment) {
		color: var(--fg-muted, #64748b);
		font-style: italic;
	}

	.wysiwyg-surface :global(.milkdown .tok-keyword) {
		color: #c084fc;
		font-weight: 600;
	}

	.wysiwyg-surface :global(.milkdown .tok-string) {
		color: #10b981;
	}

	.wysiwyg-surface :global(.milkdown .tok-number) {
		color: #f59e0b;
	}

	.wysiwyg-surface :global(.milkdown .tok-function) {
		color: #38bdf8;
	}

	.wysiwyg-surface :global(.milkdown .tok-type) {
		color: #fb7185;
	}

	.wysiwyg-surface :global(.milkdown .tok-property) {
		color: #60a5fa;
	}

	.wysiwyg-surface :global(.milkdown hr) {
		margin: 1.4em 0;
		border: 0;
		border-top: 1px solid var(--border-strong);
	}

	.wysiwyg-surface :global(.milkdown img) {
		max-width: 100%;
		border-radius: 8px;
		margin: 0.5em 0;
	}

	.wysiwyg-surface :global(.milkdown table) {
		border-collapse: collapse;
		margin: 0.8em 0;
		width: 100%;
	}

	.wysiwyg-surface :global(.milkdown th),
	.wysiwyg-surface :global(.milkdown td) {
		border: 1px solid var(--border-strong);
		padding: 6px 10px;
	}

	.wysiwyg-surface :global(.milkdown th) {
		background: var(--bg-sidebar);
		font-weight: 600;
	}
</style>
