import { describeConfirmation } from '@fiber-pay/lsp';
import type { HostedLspConfirmation } from '@fiber-pay/react/lsp';
import { useEffect, useRef } from 'react';

export function Confirmation({
  pending,
  lspPublicKey,
}: {
  pending: HostedLspConfirmation;
  lspPublicKey: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const summary = describeConfirmation(pending.request, { lspPublicKey, commitmentAsset: 'ckb' });

  return (
    <dialog
      ref={dialog}
      aria-labelledby="confirm-title"
      aria-describedby="confirm-warning"
      onCancel={(event) => {
        event.preventDefault();
        pending.reject();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          pending.reject();
        }
      }}
    >
      <div className="dialog-content">
        <p className="muted">Signature approval</p>
        <h2 id="confirm-title">{summary.title}</h2>
        <p id="confirm-warning">{summary.warning}</p>
        <dl className="confirmation-details">
          {summary.fields.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="muted">Expires at {new Date(pending.expiresAt).toLocaleTimeString()}.</p>
        <div className="actions">
          <button type="button" onClick={pending.reject}>
            Decline
          </button>
          <button type="button" className="primary" onClick={pending.approve}>
            Approve signature
          </button>
        </div>
      </div>
    </dialog>
  );
}
