<script lang="ts">
	import { formatFileSize } from '../editor/links.js';
	import type { AttachmentMeta } from '../types.js';

	interface Props {
		attachments: AttachmentMeta[];
		readOnly?: boolean;
		onopen: (att: AttachmentMeta) => void;
		onremove: (att: AttachmentMeta) => void;
	}

	let { attachments, readOnly = false, onopen, onremove }: Props = $props();
</script>

{#if attachments.length > 0}
	<div class="attachments-strip" aria-label="Adjuntos cifrados">
		<span class="label">📎 Adjuntos ({attachments.length}):</span>
		<div class="chips">
			{#each attachments as att (att.id)}
				<div class="att-chip">
					<button
						type="button"
						class="att-open"
						title={`Abrir ${att.name}`}
						onclick={() => onopen(att)}>
						{att.name} <small>({formatFileSize(att.size)})</small>
					</button>
					{#if !readOnly}
						<button
							type="button"
							class="att-del"
							title={`Eliminar ${att.name}`}
							aria-label={`Eliminar ${att.name}`}
							onclick={() => onremove(att)}>
							×
						</button>
					{/if}
				</div>
			{/each}
		</div>
	</div>
{/if}

<style>
	.attachments-strip {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px;
		padding: 6px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		font-size: 0.78rem;
	}

	.label {
		color: var(--fg-muted);
		flex-shrink: 0;
	}

	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}

	.att-chip {
		display: inline-flex;
		align-items: center;
		border: 1px solid var(--border-subtle);
		border-radius: 999px;
		background: var(--bg-surface);
		overflow: hidden;
	}

	.att-open {
		border: none;
		background: transparent;
		padding: 3px 8px;
		font-size: 0.76rem;
		cursor: pointer;
		color: var(--fg-primary);
	}

	.att-open small {
		color: var(--fg-muted);
	}

	.att-open:hover {
		background: var(--bg-hover);
	}

	.att-del {
		border: none;
		border-left: 1px solid var(--border-subtle);
		background: transparent;
		padding: 3px 7px;
		font-size: 0.85rem;
		cursor: pointer;
		color: var(--fg-muted);
	}

	.att-del:hover {
		color: var(--danger);
		background: var(--bg-hover);
	}
</style>
