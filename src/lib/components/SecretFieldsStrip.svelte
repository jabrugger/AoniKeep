<script lang="ts">
	import {
		clearClipboardSecret,
		copySecretWithAutoClear,
		generatePassphrase,
		generatePassword,
		generateTotp,
		type TotpResult,
	} from '../crypto/secretsCrypto.js';
	import type { SecretField, SecretFieldKind } from '../types.js';

	interface Props {
		secrets: SecretField[];
		readOnly?: boolean;
		openAddSignal?: number;
		onsave: (next: SecretField[]) => Promise<void> | void;
	}

	let { secrets, readOnly = false, openAddSignal = 0, onsave }: Props = $props();

	let revealedIds = $state<Set<string>>(new Set());
	let totpById = $state<Record<string, TotpResult | { error: string }>>({});
	let copiedNotice = $state<string | null>(null);
	let lastSignal = 0;

	// Editor form state
	let formOpen = $state(false);
	let editingId = $state<string | null>(null);
	let fieldKind = $state<SecretFieldKind>('password');
	let fieldLabel = $state('');
	let fieldValue = $state('');

	// Password generator sub-panel
	let genOpen = $state(false);
	let genMode = $state<'password' | 'passphrase'>('password');
	let genLength = $state(20);
	let genUpper = $state(true);
	let genLower = $state(true);
	let genDigits = $state(true);
	let genSymbols = $state(true);
	let genWords = $state(4);
	let genPreview = $state('');

	$effect(() => {
		if (openAddSignal > lastSignal) {
			lastSignal = openAddSignal;
			if (!readOnly) openAddForm();
		}
	});

	// Live 1-second ticker for any TOTP fields on this note
	$effect(() => {
		const totpFields = secrets.filter((s) => s.kind === 'totp');
		if (totpFields.length === 0) {
			totpById = {};
			return;
		}
		let cancelled = false;
		const refresh = async () => {
			const next: Record<string, TotpResult | { error: string }> = {};
			for (const field of totpFields) {
				try {
					next[field.id] = await generateTotp(field.value);
				} catch (err) {
					next[field.id] = {
						error: err instanceof Error ? err.message : 'Secreto TOTP inválido',
					};
				}
			}
			if (!cancelled) totpById = next;
		};
		void refresh();
		const interval = setInterval(() => void refresh(), 1000);
		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	});

	function formatTotpCode(code: string): string {
		if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
		if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
		return code;
	}

	function toggleReveal(id: string) {
		const next = new Set(revealedIds);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		revealedIds = next;
	}

	async function copyValue(value: string, isSecret: boolean, label: string) {
		try {
			await copySecretWithAutoClear(value, isSecret ? 30_000 : 0, () => {
				if (isSecret) copiedNotice = null;
			});
			copiedNotice = isSecret
				? `📋 "${label}" copiado — se limpiará del portapapeles en 30 s`
				: `📋 "${label}" copiado`;
			if (!isSecret) {
				setTimeout(() => {
					if (copiedNotice === `📋 "${label}" copiado`) copiedNotice = null;
				}, 2000);
			}
		} catch {
			copiedNotice = 'No se pudo acceder al portapapeles.';
		}
	}

	function openAddForm() {
		editingId = null;
		fieldKind = 'password';
		fieldLabel = '';
		fieldValue = '';
		genOpen = false;
		formOpen = true;
	}

	function openEditForm(field: SecretField) {
		editingId = field.id;
		fieldKind = field.kind;
		fieldLabel = field.label;
		fieldValue = field.value;
		genOpen = false;
		formOpen = true;
	}

	function regeneratePreview() {
		genPreview =
			genMode === 'passphrase'
				? generatePassphrase(genWords)
				: generatePassword({
						length: genLength,
						uppercase: genUpper,
						lowercase: genLower,
						digits: genDigits,
						symbols: genSymbols,
					});
	}

	function toggleGenerator() {
		genOpen = !genOpen;
		if (genOpen) regeneratePreview();
	}

	async function handleSaveField(e: SubmitEvent) {
		e.preventDefault();
		const label = fieldLabel.trim() || (fieldKind === 'totp' ? 'Código 2FA' : fieldKind === 'password' ? 'Contraseña' : 'Usuario');
		const value = fieldValue.trim();
		if (!value) return;

		let next: SecretField[];
		if (editingId) {
			next = secrets.map((s) =>
				s.id === editingId ? { ...s, kind: fieldKind, label, value } : s,
			);
		} else {
			next = [
				...secrets,
				{
					id: globalThis.crypto.randomUUID(),
					kind: fieldKind,
					label,
					value,
				},
			];
		}
		await onsave(next);
		formOpen = false;
		fieldLabel = '';
		fieldValue = '';
	}

	async function handleDeleteField(id: string) {
		const next = secrets.filter((s) => s.id !== id);
		await onsave(next);
	}
</script>

{#if secrets.length > 0 || formOpen}
	<section class="secrets-strip" aria-label="Campos secretos cifrados">
		<div class="secrets-header">
			<span class="title">🔑 Campos secretos ({secrets.length})</span>
			{#if !readOnly && !formOpen}
				<button type="button" class="mini-btn" onclick={openAddForm}>+ Agregar</button>
			{/if}
		</div>

		{#if copiedNotice}
			<div class="copied-banner" role="status">
				<span>{copiedNotice}</span>
				<button
					type="button"
					class="clear-clip-btn"
					onclick={() => void clearClipboardSecret(() => (copiedNotice = null))}>
					Limpiar ahora
				</button>
			</div>
		{/if}

		{#if secrets.length > 0}
			<div class="fields-grid">
				{#each secrets as field (field.id)}
					{@const revealed = revealedIds.has(field.id)}
					{@const totp = field.kind === 'totp' ? totpById[field.id] : undefined}
					<div class="field-row">
						<span class="field-label">{field.label}</span>

						<div class="field-val">
							{#if field.kind === 'totp'}
								{#if totp && 'code' in totp}
									<code class="totp-code">{formatTotpCode(totp.code)}</code>
									<span class="totp-ttl" title="Segundos restantes">{totp.remainingSeconds}s</span>
								{:else if totp && 'error' in totp}
									<span class="totp-err">{totp.error}</span>
								{:else}
									<code>••• •••</code>
								{/if}
							{:else if field.kind === 'password'}
								<code class="secret-val">{revealed ? field.value : '••••••••••••'}</code>
							{:else}
								<code class="secret-val">{field.value}</code>
							{/if}
						</div>

						<div class="field-actions">
							{#if field.kind === 'password'}
								<button
									type="button"
									class="mini-btn"
									title={revealed ? 'Ocultar' : 'Mostrar'}
									onclick={() => toggleReveal(field.id)}>
									{revealed ? '🙈' : '👁️'}
								</button>
							{/if}
							<button
								type="button"
								class="mini-btn"
								title={field.kind === 'text' ? 'Copiar' : 'Copiar (limpia portapapeles en 30 s)'}
								onclick={() => {
									if (field.kind === 'totp') {
										if (totp && 'code' in totp) void copyValue(totp.code, true, field.label);
									} else {
										void copyValue(field.value, field.kind === 'password', field.label);
									}
								}}>
								📋
							</button>
							{#if !readOnly}
								<button
									type="button"
									class="mini-btn"
									title="Editar"
									onclick={() => openEditForm(field)}>
									✎
								</button>
								<button
									type="button"
									class="mini-btn danger"
									title="Eliminar"
									onclick={() => void handleDeleteField(field.id)}>
									×
								</button>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}

		{#if formOpen && !readOnly}
			<form class="add-form" onsubmit={handleSaveField}>
				<div class="form-row">
					<select bind:value={fieldKind} aria-label="Tipo de campo">
						<option value="password">🔑 Contraseña / Secreto</option>
						<option value="text">👤 Usuario / Texto</option>
						<option value="totp">⏱️ Código 2FA (TOTP)</option>
					</select>
					<input
						type="text"
						bind:value={fieldLabel}
						placeholder={fieldKind === 'totp'
							? 'Ej: 2FA GitHub'
							: fieldKind === 'password'
								? 'Ej: Contraseña'
								: 'Ej: Usuario / Email'} />
				</div>

				<div class="form-row">
					<input
						type={fieldKind === 'password' ? 'password' : 'text'}
						bind:value={fieldValue}
						placeholder={fieldKind === 'totp'
							? 'Secreto Base32 (ej: JBSWY3DPEHPK3PXP) o URI otpauth://'
							: 'Valor del campo'}
						required />
					{#if fieldKind === 'password'}
						<button type="button" class="mini-btn" onclick={toggleGenerator}>
							🎲 Generar
						</button>
					{/if}
				</div>

				{#if genOpen && fieldKind === 'password'}
					<div class="gen-box">
						<div class="gen-top">
							<button
								type="button"
								class="mini-btn"
								class:active={genMode === 'password'}
								onclick={() => {
									genMode = 'password';
									regeneratePreview();
								}}>
								Caracteres
							</button>
							<button
								type="button"
								class="mini-btn"
								class:active={genMode === 'passphrase'}
								onclick={() => {
									genMode = 'passphrase';
									regeneratePreview();
								}}>
								Frase segura
							</button>
							<div class="spacer"></div>
							<button type="button" class="mini-btn" onclick={regeneratePreview}>↻ Otra</button>
							<button
								type="button"
								class="mini-btn primary"
								onclick={() => {
									fieldValue = genPreview;
									genOpen = false;
								}}>
								Usar
							</button>
						</div>

						<code class="gen-preview">{genPreview}</code>

						{#if genMode === 'password'}
							<div class="gen-opts">
								<label>
									Largo ({genLength}):
									<input
										type="range"
										min="8"
										max="48"
										bind:value={genLength}
										oninput={regeneratePreview} />
								</label>
								<label><input type="checkbox" bind:checked={genUpper} onchange={regeneratePreview} /> A-Z</label>
								<label><input type="checkbox" bind:checked={genLower} onchange={regeneratePreview} /> a-z</label>
								<label><input type="checkbox" bind:checked={genDigits} onchange={regeneratePreview} /> 0-9</label>
								<label><input type="checkbox" bind:checked={genSymbols} onchange={regeneratePreview} /> !@#</label>
							</div>
						{:else}
							<div class="gen-opts">
								<label>
									Palabras ({genWords}):
									<input
										type="range"
										min="3"
										max="7"
										bind:value={genWords}
										oninput={regeneratePreview} />
								</label>
							</div>
						{/if}
					</div>
				{/if}

				<div class="form-actions">
					<button type="button" class="mini-btn" onclick={() => (formOpen = false)}>Cancelar</button>
					<button type="submit" class="mini-btn primary">Guardar</button>
				</div>
			</form>
		{/if}
	</section>
{/if}

<style>
	.secrets-strip {
		padding: 8px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: color-mix(in srgb, var(--bg-sidebar) 70%, var(--bg-surface));
		display: flex;
		flex-direction: column;
		gap: 6px;
		font-size: 0.8rem;
	}

	.secrets-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}

	.title {
		font-size: 0.76rem;
		font-weight: 600;
		color: var(--fg-secondary);
	}

	.copied-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 4px 8px;
		border-radius: 6px;
		background: color-mix(in srgb, #10b981 16%, var(--bg-surface));
		color: var(--fg-primary);
		font-size: 0.75rem;
	}

	.clear-clip-btn {
		border: none;
		background: transparent;
		color: var(--accent, #2563eb);
		font-size: 0.74rem;
		cursor: pointer;
		font-weight: 600;
	}

	.fields-grid {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.field-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		flex-wrap: wrap;
	}

	.field-label {
		font-weight: 600;
		color: var(--fg-secondary);
		min-width: 96px;
		font-size: 0.76rem;
	}

	.field-val {
		flex: 1;
		min-width: 120px;
		display: flex;
		align-items: center;
		gap: 8px;
		overflow: hidden;
	}

	.secret-val {
		font-family: Consolas, 'Cascadia Code', monospace;
		font-size: 0.82rem;
		color: var(--fg-primary);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.totp-code {
		font-family: Consolas, 'Cascadia Code', monospace;
		font-size: 0.96rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		color: var(--accent, #2563eb);
	}

	.totp-ttl {
		font-size: 0.72rem;
		padding: 1px 6px;
		border-radius: 999px;
		border: 1px solid var(--border-subtle);
		color: var(--fg-secondary);
	}

	.totp-err {
		color: var(--danger, #ef4444);
		font-size: 0.76rem;
	}

	.field-actions {
		display: flex;
		gap: 4px;
	}

	.mini-btn {
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		border-radius: 5px;
		padding: 2px 7px;
		font-size: 0.74rem;
		cursor: pointer;
	}

	.mini-btn:hover {
		background: var(--bg-hover);
	}

	.mini-btn.active,
	.mini-btn.primary {
		border-color: var(--accent, #2563eb);
		background: var(--accent, #2563eb);
		color: #fff;
	}

	.mini-btn.danger {
		color: var(--danger, #ef4444);
	}

	.add-form {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
	}

	.form-row {
		display: flex;
		gap: 6px;
		flex-wrap: wrap;
	}

	.form-row select,
	.form-row input {
		flex: 1;
		min-width: 140px;
		padding: 5px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		font-size: 0.8rem;
	}

	.gen-box {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px;
		border-radius: 6px;
		border: 1px dashed var(--border-subtle);
		background: var(--bg-sidebar);
	}

	.gen-top {
		display: flex;
		align-items: center;
		gap: 4px;
	}

	.spacer {
		flex: 1;
	}

	.gen-preview {
		font-family: Consolas, 'Cascadia Code', monospace;
		font-size: 0.86rem;
		padding: 5px 8px;
		border-radius: 5px;
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle);
		word-break: break-all;
	}

	.gen-opts {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
		font-size: 0.75rem;
		color: var(--fg-secondary);
	}

	.form-actions {
		display: flex;
		justify-content: flex-end;
		gap: 6px;
	}
</style>
