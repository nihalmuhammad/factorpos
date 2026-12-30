// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** "Show in online store" in the product's form. */
import { useText } from './text';

export default function OnlineTick(props: { on: boolean; onChange: (on: boolean) => void }) {
  const text = useText();
  return (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={props.on}
        onChange={(event) => props.onChange(event.target.checked)}
        className="rounded border-gray-300 dark:border-border text-brand focus:ring-brand"
      />
      <span className="text-sm text-foreground">{text('product.online')}</span>
    </label>
  );
}
