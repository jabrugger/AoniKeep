<script lang="ts">
	import { untrack } from 'svelte';
	import { formatFileSize } from '../editor/links.js';
	import {
		createAoniKeepBackup,
		flatBackupToImportedTree,
		insertImportedTreeIntoVault,
		parseAoniKeepBackup,
		type ImportedTreeNode,
	} from '../portability/aonikeepBackup.js';
	import {
		exportSubtreeToHtml,
		exportSubtreeToMarkdown,
		printHtmlToPdf,
		triggerTextDownload,
	} from '../portability/exporters.js';
	import {
		parseCherryTreeCtd,
		parseJoplinJex,
		parseStandardNotesJson,
	} from '../portability/importers.js';
	import {
		autoBackupManager,
		DEFAULT_AUTO_BACKUP_CONFIG,
		type AutoBackupConfig,
		type AutoBackupFrequency,
		type LocalBackupFileInfo,
	} from '../stores/autoBackup.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';

	interface Props {
		vault: VaultStore;
		containerId?: string;
		containerName: string;
		onclose: () => void;
	}

	let { vault, containerId = '', containerName, onclose }: Props = $props();

	const desktopMode = isTauriDesktop();
	let tab = $state<'export' | 'import' | 'auto'>('export');
	let includeChildren = $state(true);
	let backupEncrypted = $state(true);
	let includeLockedProtected = $state(false);
	let backupPassword = $state('');
	let busy = $state(false);
	let statusMsg = $state<string | null>(null);
	let errorMsg = $state<string | null>(null);

	let autoCfg = $state<AutoBackupConfig>({ ...DEFAULT_AUTO_BACKUP_CONFIG });
	let autoFiles = $state<LocalBackupFileInfo[]>([]);
	let autoBusy = $state(false);

	$effect(() => {
		const cid = containerId;
		const currentTab = tab;
		untrack(() => {
			if (!cid) return;
			const loaded = autoBackupManager.getConfig(cid);
			autoCfg = loaded;
			if (desktopMode && currentTab === 'auto' && loaded.folderPath.trim()) {
				void refreshAutoBackupList();
			}
		});
	});

	async function refreshAutoBackupList() {
		if (!desktopMode || !containerId || !autoCfg.folderPath.trim()) {
			autoFiles = [];
			return;
		}
		try {
			autoFiles = await autoBackupManager.listBackups(containerId, containerName);
		} catch {
			autoFiles = [];
		}
	}

	function saveAutoConfig(patch: Partial<AutoBackupConfig>) {
		if (!containerId) return;
		autoCfg = autoBackupManager.updateConfig(containerId, patch);
	}

	async function handlePickAutoFolder() {
		errorMsg = null;
		statusMsg = null;
		try {
			const selected = await autoBackupManager.pickFolder();
			if (selected) {
				saveAutoConfig({ folderPath: selected });
				await refreshAutoBackupList();
			}
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo elegir la carpeta.';
		}
	}

	async function handleOpenAutoFolder() {
		errorMsg = null;
		try {
			await autoBackupManager.openFolder(autoCfg.folderPath);
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo abrir la carpeta.';
		}
	}

	async function handleRunAutoBackupNow() {
		if (!containerId) return;
		errorMsg = null;
		statusMsg = null;
		if (!autoCfg.folderPath.trim()) {
			errorMsg = 'Elegí una carpeta destino antes de ejecutar el backup.';
			return;
		}
		autoBusy = true;
		try {
			saveAutoConfig({ folderPath: autoCfg.folderPath.trim() });
			const res = await autoBackupManager.runBackupNow(containerId, containerName, vault);
			autoCfg = autoBackupManager.getConfig(containerId);
			await refreshAutoBackupList();
			statusMsg = `Backup guardado: ${res.filename} (${formatFileSize(res.sizeBytes)}${res.prunedCount > 0 ? `, ${res.prunedCount} antigua(s) rotada(s)` : ''}).`;
		} catch (err) {
			autoCfg = autoBackupManager.getConfig(containerId);
			errorMsg = err instanceof Error ? err.message : 'No se pudo ejecutar el backup local.';
		} finally {
			autoBusy = false;
		}
	}

	function formatBackupTimestamp(ts: number | null): string {
		if (!ts) return 'Nunca';
		return new Date(ts).toLocaleString('es-AR', {
			day: '2-digit',
			month: '2-digit',
			year: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
		});
	}

	function slug(text: string): string {
		return (text || 'aonikeep')
			.toLowerCase()
			.replace(/[^a-z0-9-_]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48);
	}

	async function handleExportBackup() {
		errorMsg = null;
		statusMsg = null;
		if (backupEncrypted && backupPassword.trim().length < 8) {
			errorMsg = 'Ingresá una contraseña de al menos 8 caracteres para cifrar el backup.';
			return;
		}
		if (includeLockedProtected && !backupEncrypted) {
			errorMsg = 'Para incluir notas protegidas bloqueadas, el backup debe estar cifrado.';
			return;
		}
		busy = true;
		try {
			const { nodes, bodies, attachments, skippedProtectedCount } =
				await vault.getAllDecryptedDataForBackup(includeLockedProtected);
			const content = await createAoniKeepBackup(
				nodes,
				bodies,
				containerName,
				backupEncrypted ? backupPassword : undefined,
				attachments,
			);
			const date = new Date().toISOString().slice(0, 10);
			triggerTextDownload(
				`${slug(containerName)}-${date}.aonikeep`,
				content,
				'application/json;charset=utf-8',
			);
			statusMsg = `Backup .aonikeep exportado (${nodes.length} notas, ${attachments.length} adjuntos${skippedProtectedCount > 0 ? `, ${skippedProtectedCount} protegida(s) omitida(s)` : ''}).`;
			backupPassword = '';
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'Error al exportar backup.';
		} finally {
			busy = false;
		}
	}

	async function handleExportDoc(format: 'md' | 'html' | 'pdf') {
		errorMsg = null;
		statusMsg = null;
		const rootId = vault.selectedNodeId;
		if (!rootId) {
			errorMsg = 'Seleccioná primero un nodo en el árbol.';
			return;
		}
		busy = true;
		try {
			const bodies = await vault.getSearchableBodies();
			const title = vault.selectedNode?.title || 'nota';
			if (format === 'md') {
				const md = exportSubtreeToMarkdown(vault.nodes, bodies, rootId, includeChildren);
				triggerTextDownload(`${slug(title)}.md`, md, 'text/markdown;charset=utf-8');
				statusMsg = 'Exportado a Markdown (.md).';
			} else if (format === 'html') {
				const html = exportSubtreeToHtml(vault.nodes, bodies, rootId, includeChildren);
				triggerTextDownload(`${slug(title)}.html`, html, 'text/html;charset=utf-8');
				statusMsg = 'Exportado a HTML (.html).';
			} else {
				const html = exportSubtreeToHtml(vault.nodes, bodies, rootId, includeChildren);
				printHtmlToPdf(html);
				statusMsg = 'Vista de impresión abierta (elegí "Guardar como PDF").';
			}
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'Error al exportar.';
		} finally {
			busy = false;
		}
	}

	async function handleImportFile(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;

		errorMsg = null;
		statusMsg = null;
		busy = true;

		try {
			const lower = file.name.toLowerCase();
			let importedRoots: ImportedTreeNode[] = [];

			let importedAttachments: import('../portability/aonikeepBackup.js').ExportedAttachmentRecord[] = [];

			if (lower.endsWith('.aonikeep')) {
				const text = await file.text();
				let payload;
				try {
					payload = await parseAoniKeepBackup(text);
				} catch (err) {
					if (err instanceof Error && err.message === 'PASSWORD_REQUIRED') {
						const pass = window.prompt('Este backup .aonikeep está cifrado. Ingresá su contraseña:');
						if (!pass) {
							busy = false;
							return;
						}
						payload = await parseAoniKeepBackup(text, pass);
					} else {
						throw err;
					}
				}
				importedRoots = flatBackupToImportedTree(payload.nodes);
				importedAttachments = payload.attachments ?? [];
			} else if (lower.endsWith('.ctd')) {
				const xml = await file.text();
				importedRoots = parseCherryTreeCtd(xml);
			} else if (lower.endsWith('.jex')) {
				const bytes = new Uint8Array(await file.arrayBuffer());
				importedRoots = parseJoplinJex(bytes);
			} else if (lower.endsWith('.json')) {
				const json = await file.text();
				importedRoots = parseStandardNotesJson(json);
			} else if (lower.endsWith('.md') || lower.endsWith('.txt')) {
				const content = await file.text();
				importedRoots = [
					{
						title: file.name.replace(/\.(md|txt)$/i, ''),
						content,
						children: [],
					},
				];
			} else if (lower.endsWith('.ctb') || lower.endsWith('.ctx')) {
				throw new Error(
					'Para archivos SQLite/cifrados de CherryTree (.ctb/.ctx), exportalo desde CherryTree como XML (.ctd) y se importa con todo su árbol al instante.',
				);
			} else {
				throw new Error(
					'Formato no reconocido. Soportados: .aonikeep, .ctd (CherryTree), .jex (Joplin), .json (Standard Notes) y .md.',
				);
			}

			const count = await insertImportedTreeIntoVault(
				vault,
				importedRoots,
				null,
				importedAttachments,
			);
			statusMsg = `Se importaron ${count} nota(s) desde "${file.name}".`;
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo importar el archivo.';
		} finally {
			busy = false;
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Importar y Exportar"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<div>
				<strong>📦 Importar / Exportar — {containerName}</strong>
				<div class="tabs">
					<button
						type="button"
						class="tab-btn"
						class:active={tab === 'export'}
						onclick={() => (tab = 'export')}>
						Exportar y Backup
					</button>
					<button
						type="button"
						class="tab-btn"
						class:active={tab === 'import'}
						onclick={() => (tab = 'import')}>
						Importar notas
					</button>
					<button
						type="button"
						class="tab-btn"
						class:active={tab === 'auto'}
						onclick={() => {
							tab = 'auto';
							void refreshAutoBackupList();
						}}>
						🛡️ Auto-backup
					</button>
				</div>
			</div>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			{#if tab === 'export'}
				<section class="section">
					<h3>Backup portable de notas y adjuntos (.aonikeep)</h3>
					<label class="checkbox-row">
						<input type="checkbox" bind:checked={backupEncrypted} />
						<span>Cifrar archivo con contraseña (AES-256-GCM)</span>
					</label>
					<label class="checkbox-row">
						<input
							type="checkbox"
							bind:checked={includeLockedProtected}
							disabled={!backupEncrypted} />
						<span>Incluir notas protegidas bloqueadas (solo en backup cifrado)</span>
					</label>
					{#if backupEncrypted}
						<input
							type="password"
							class="text-input"
							bind:value={backupPassword}
							placeholder="Contraseña para el archivo .aonikeep…" />
					{/if}
					<button
						type="button"
						class="primary-btn"
						disabled={busy}
						onclick={() => void handleExportBackup()}>
						💾 Descargar backup .aonikeep
					</button>
				</section>

				<section class="section">
					<h3>Exportar nota o subárbol actual</h3>
					<label class="checkbox-row">
						<input type="checkbox" bind:checked={includeChildren} />
						<span>Incluir sub-notas (todo el subárbol)</span>
					</label>
					<div class="btn-row">
						<button
							type="button"
							class="sec-btn"
							disabled={busy || !vault.selectedNodeId}
							onclick={() => void handleExportDoc('md')}>
							Markdown (.md)
						</button>
						<button
							type="button"
							class="sec-btn"
							disabled={busy || !vault.selectedNodeId}
							onclick={() => void handleExportDoc('html')}>
							HTML (.html)
						</button>
						<button
							type="button"
							class="sec-btn"
							disabled={busy || !vault.selectedNodeId}
							onclick={() => void handleExportDoc('pdf')}>
							PDF (Imprimir)
						</button>
					</div>
				</section>
			{:else if tab === 'import'}
				<section class="section">
					<h3>Importar a este contenedor</h3>
					<p class="hint">
						Formatos soportados:
						<strong>.aonikeep</strong> (backup cifrado o abierto),
						<strong>.ctd</strong> (CherryTree XML),
						<strong>.jex</strong> (Joplin),
						<strong>.json</strong> (Standard Notes) y
						<strong>.md</strong> (Markdown).
					</p>
					<label class="file-drop">
						<input
							type="file"
							accept=".aonikeep,.ctd,.ctb,.ctx,.jex,.json,.md,.txt"
							disabled={busy}
							onchange={handleImportFile} />
						<span>{busy ? 'Importando…' : '📂 Elegir archivo para importar'}</span>
					</label>
				</section>
			{:else if tab === 'auto'}
				<section class="section">
					<h3>Backups automáticos programados (.aonikeep)</h3>
					{#if !desktopMode}
						<p class="hint">
							Los backups automáticos programados en una carpeta local están disponibles en la app de escritorio <strong>Windows (Tauri)</strong>. En la versión Web podés descargar copias cifradas <code>.aonikeep</code> desde la pestaña <em>Exportar y Backup</em>.
						</p>
					{:else if !containerId}
						<p class="hint">Abrí un contenedor para configurar sus backups automáticos.</p>
					{:else}
						<p class="hint">
							🔐 Cada copia se cifra con <strong>AES-256-GCM</strong> usando la clave maestra del contenedor (no se guarda ninguna contraseña en disco). Para restaurarla en el futuro usás tu clave maestra.
						</p>

						<label class="checkbox-row">
							<input
								type="checkbox"
								checked={autoCfg.enabled}
								onchange={(e) => saveAutoConfig({ enabled: e.currentTarget.checked })} />
							<span>Activar backups automáticos programados para este contenedor</span>
						</label>

						<div class="field-row">
							<input
								type="text"
								class="folder-input"
								value={autoCfg.folderPath}
								placeholder="Ej: D:\Backups\AoniKeep"
								onchange={(e) => {
									saveAutoConfig({ folderPath: e.currentTarget.value.trim() });
									void refreshAutoBackupList();
								}} />
							<button type="button" class="sec-btn" onclick={() => void handlePickAutoFolder()}>
								📁 Elegir…
							</button>
							<button
								type="button"
								class="sec-btn"
								disabled={!autoCfg.folderPath.trim()}
								onclick={() => void handleOpenAutoFolder()}>
								📂 Abrir
							</button>
						</div>

						<div class="auto-grid">
							<label class="field-label">
								<span>Frecuencia</span>
								<select
									value={autoCfg.frequency}
									onchange={(e) =>
										saveAutoConfig({
											frequency: e.currentTarget.value as AutoBackupFrequency,
										})}>
									<option value="daily">Diario (cada 24 h)</option>
									<option value="weekly">Semanal (cada 7 días)</option>
								</select>
							</label>
							<label class="field-label">
								<span>Retención</span>
								<select
									value={String(autoCfg.retentionCount)}
									onchange={(e) =>
										saveAutoConfig({ retentionCount: Number(e.currentTarget.value) })}>
									<option value="3">Últimas 3 copias</option>
									<option value="5">Últimas 5 copias</option>
									<option value="7">Últimas 7 copias</option>
									<option value="14">Últimas 14 copias</option>
									<option value="30">Últimas 30 copias</option>
								</select>
							</label>
						</div>

						<label class="checkbox-row">
							<input
								type="checkbox"
								checked={autoCfg.includeProtected}
								onchange={(e) =>
									saveAutoConfig({ includeProtected: e.currentTarget.checked })} />
							<span>Incluir notas protegidas (siempre dentro del archivo cifrado)</span>
						</label>

						<div class="btn-row">
							<button
								type="button"
								class="primary-btn"
								disabled={autoBusy || !autoCfg.folderPath.trim()}
								onclick={() => void handleRunAutoBackupNow()}>
								{autoBusy ? 'Generando backup…' : '💾 Hacer backup ahora'}
							</button>
						</div>

						<div class="auto-status">
							<span><strong>Último backup:</strong> {formatBackupTimestamp(autoCfg.lastBackupAt)}</span>
							{#if autoCfg.lastBackupFile}
								<small class="mono">{autoCfg.lastBackupFile}</small>
							{/if}
							{#if autoCfg.lastError && !errorMsg}
								<small class="error-inline">Último error: {autoCfg.lastError}</small>
							{/if}
						</div>

						{#if autoFiles.length > 0}
							<div class="backup-list">
								<div class="backup-list-head">
									<span>Copias en carpeta ({autoFiles.length})</span>
								</div>
								{#each autoFiles as file (file.path)}
									<div class="backup-item">
										<span class="mono">{file.name}</span>
										<small>{formatFileSize(file.sizeBytes)}</small>
									</div>
								{/each}
							</div>
						{/if}
					{/if}
				</section>
			{/if}

			{#if statusMsg}
				<p class="ok" role="status">{statusMsg}</p>
			{/if}
			{#if errorMsg}
				<p class="error" role="alert">{errorMsg}</p>
			{/if}
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 80;
		background: rgba(0, 0, 0, 0.58);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 520px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.tabs {
		display: flex;
		gap: 6px;
		margin-top: 8px;
	}

	.tab-btn {
		padding: 5px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.tab-btn.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	.close-btn {
		border: none;
		background: transparent;
		font-size: 1.3rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.modal-body {
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	.section {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 12px;
		border-radius: 10px;
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle);
	}

	h3 {
		margin: 0;
		font-size: 0.9rem;
	}

	.hint {
		margin: 0;
		font-size: 0.82rem;
		color: var(--fg-secondary);
		line-height: 1.45;
	}

	.checkbox-row {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.84rem;
		color: var(--fg-secondary);
	}

	.text-input {
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.86rem;
	}

	.btn-row {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}

	.primary-btn {
		align-self: flex-start;
		padding: 8px 14px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		font-size: 0.85rem;
		cursor: pointer;
	}

	.sec-btn {
		padding: 7px 12px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		font-size: 0.82rem;
		cursor: pointer;
	}

	.sec-btn:disabled,
	.primary-btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.file-drop {
		display: grid;
		place-items: center;
		padding: 20px;
		border-radius: 10px;
		border: 2px dashed var(--border-strong);
		cursor: pointer;
		font-size: 0.9rem;
		color: var(--accent);
	}

	.file-drop input {
		display: none;
	}

	.ok {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--success) 16%, transparent);
		color: var(--success);
		font-size: 0.84rem;
	}

	.error {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 14%, transparent);
		color: var(--danger);
		font-size: 0.84rem;
	}

	.field-row {
		display: flex;
		gap: 6px;
		align-items: center;
		flex-wrap: wrap;
	}

	.folder-input {
		flex: 1;
		min-width: 180px;
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.84rem;
	}

	.auto-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
	}

	.field-label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: 0.78rem;
		color: var(--fg-secondary);
	}

	.field-label select {
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.84rem;
	}

	.auto-status {
		display: flex;
		flex-direction: column;
		gap: 2px;
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.error-inline {
		color: var(--danger);
	}

	.mono {
		font-family: Consolas, 'Cascadia Code', monospace;
		font-size: 0.74rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.backup-list {
		display: flex;
		flex-direction: column;
		gap: 4px;
		max-height: 150px;
		overflow-y: auto;
		padding: 8px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-app);
	}

	.backup-list-head {
		font-size: 0.74rem;
		font-weight: 600;
		color: var(--fg-secondary);
		margin-bottom: 2px;
	}

	.backup-item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		color: var(--fg-primary);
	}

	.backup-item small {
		color: var(--fg-secondary);
		flex-shrink: 0;
		font-size: 0.74rem;
	}
</style>
