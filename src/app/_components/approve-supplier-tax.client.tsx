"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

export function ApproveSupplierTax({ sourceNumber, sourceDocumentId, lineNumbers }: {
  sourceNumber: string;
  sourceDocumentId: string;
  lineNumbers: readonly number[];
}) {
  const router = useRouter();
  const idempotencyKey = useRef<string>(null);
  const [state, setState] = useState<"ready" | "pending" | "approved">("ready");
  const [error, setError] = useState("");

  async function approve() {
    setState("pending");
    setError("");
    idempotencyKey.current ??= crypto.randomUUID();
    try {
      const response = await fetch("/api/payables/bills/approve-source-tax", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceNumber, sourceDocumentId, lineNumbers, idempotencyKey: idempotencyKey.current }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) {
        throw new Error(result?.error ?? "Could not approve the saved tax. Try again.");
      }
      setState("approved");
      router.refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not approve the saved tax. Try again.");
      setState("ready");
    }
  }

  return (
    <div className="supplier-tax-approval-action">
      {state === "approved" ? <p role="status">Approved. Bill remains a draft.</p> : (
        <button type="button" className="primary-button" aria-label={`Approve source tax for bill ${sourceNumber}`}
          disabled={state === "pending"} onClick={() => void approve()}>
          {state === "pending" ? "Approving…" : "Approve"}
        </button>
      )}
      {error && <p className="validation-message validation-error" role="alert">{error}</p>}
    </div>
  );
}
