'use client';

// FactorPOS: Customers → Import. Checks a CSV file first (nothing is saved),
// then adds only the new customers. Existing customers are never changed.
import { useRef, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { Download, Upload, X } from 'lucide-react';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Ltr } from '@/components/layout/Ltr';

type IssueCode = 'exists' | 'duplicate' | 'name_required' | 'phone_invalid' | 'too_long';

interface ImportResult {
  dry_run: boolean;
  total: number;
  created: number;
  skipped_existing: number;
  skipped_duplicate: number;
  invalid: number;
  issues: Array<{ row: number; name: string; phone: string; code: IssueCode; message: string }>;
  issues_truncated: boolean;
}

const TEMPLATE_CSV = 'name,phone,email,address,notes\r\n';

const REASON_KEYS = {
  exists: 'importReasonExists',
  duplicate: 'importReasonDuplicate',
  name_required: 'importReasonNameRequired',
  phone_invalid: 'importReasonPhoneInvalid',
  too_long: 'importReasonTooLong',
} as const satisfies Record<IssueCode, string>;

function serverError(error: unknown): string | undefined {
  if (!axios.isAxiosError(error)) return undefined;
  const message = error.response?.data?.error;
  return typeof message === 'string' && message ? message : undefined;
}

export default function CustomerImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  const t = useTranslations('customers');
  const tCustomer = useTranslations('customer');
  const tCommon = useTranslations('common');
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const downloadTemplate = () => {
    // A BOM makes Excel open the file as UTF-8, so Arabic names survive.
    const blob = new Blob(['﻿' + TEMPLATE_CSV], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'customers-template.csv';
    link.click();
    URL.revokeObjectURL(url);
  };

  const checkFile = async (file: File) => {
    setFileName(file.name);
    setPreview(null);
    setError('');
    setBusy(true);
    try {
      const text = await file.text();
      setCsv(text);
      const { data } = await api.post<ImportResult>('/customers/import', {
        csv: text,
        dry_run: true,
      });
      setPreview(data);
    } catch (err: unknown) {
      setError(serverError(err) || tCommon('importFailed'));
    } finally {
      setBusy(false);
    }
  };

  const runImport = async () => {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post<ImportResult>('/customers/import', {
        csv,
        dry_run: false,
      });
      toast.success(t('importDone', { count: data.created }));
      onImported();
      onClose();
    } catch (err: unknown) {
      setError(serverError(err) || tCommon('importFailed'));
    } finally {
      setBusy(false);
    }
  };

  const stats = preview
    ? [
        { label: t('importToAdd'), value: preview.created, tone: 'text-green-600' },
        {
          label: t('importAlreadyExist'),
          value: preview.skipped_existing,
          tone: 'text-foreground',
        },
        { label: t('importRepeated'), value: preview.skipped_duplicate, tone: 'text-foreground' },
        { label: t('importProblems'), value: preview.invalid, tone: 'text-red-600' },
      ]
    : [];

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div
        data-testid="customer-import-dialog"
        className="bg-card rounded-2xl p-6 w-full max-w-2xl max-h-[90vh] flex flex-col"
      >
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-lg font-bold">{t('importTitle')}</h2>
          <button onClick={onClose} aria-label={tCommon('close')}>
            <X size={20} className="text-gray-400" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto min-h-0">
          <div className="bg-muted rounded-xl p-4 space-y-2 text-sm text-muted-foreground">
            <p>{t('importHelp')}</p>
            <p>{t('importExcelHint')}</p>
          </div>

          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={downloadTemplate}
              className="flex items-center gap-2 px-4 py-2 text-sm border border-border rounded-lg bg-card hover:bg-muted font-medium"
            >
              <Download size={14} /> {t('importTemplate')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
              className="flex items-center gap-2 px-4 py-2 text-sm border border-border rounded-lg bg-card hover:bg-muted font-medium disabled:opacity-50"
            >
              <Upload size={14} /> {t('importChooseFile')}
            </button>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              data-testid="customer-import-file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void checkFile(file);
              }}
            />
            {fileName && (
              <span className="self-center text-sm text-muted-foreground truncate">{fileName}</span>
            )}
          </div>

          {busy && !preview && (
            <p className="text-sm text-muted-foreground">{t('importChecking')}</p>
          )}
          {error && <p className="text-sm text-red-600">{error}</p>}

          {preview && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {stats.map((stat) => (
                  <div key={stat.label} className="rounded-xl border border-border p-3">
                    <p className="text-xs text-muted-foreground mb-0.5">{stat.label}</p>
                    <p className={`text-lg font-bold ${stat.tone}`}>{stat.value}</p>
                  </div>
                ))}
              </div>

              {preview.issues.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold text-muted-foreground uppercase mb-2">
                    {t('importSkippedRows')}
                  </h3>
                  <div className="border border-border rounded-lg max-h-64 overflow-y-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-muted sticky top-0">
                        <tr>
                          <th className="text-start px-3 py-2 text-xs font-medium text-muted-foreground">
                            {t('importColumnRow')}
                          </th>
                          <th className="text-start px-3 py-2 text-xs font-medium text-muted-foreground">
                            {tCustomer('name')}
                          </th>
                          <th className="text-start px-3 py-2 text-xs font-medium text-muted-foreground">
                            {tCustomer('phone')}
                          </th>
                          <th className="text-start px-3 py-2 text-xs font-medium text-muted-foreground">
                            {t('importColumnReason')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {preview.issues.map((issue) => (
                          <tr key={issue.row}>
                            <td className="px-3 py-2 text-muted-foreground">{issue.row}</td>
                            <td className="px-3 py-2">{issue.name || '—'}</td>
                            <td className="px-3 py-2">
                              <Ltr>{issue.phone || '—'}</Ltr>
                            </td>
                            <td className="px-3 py-2 text-muted-foreground">
                              {t(REASON_KEYS[issue.code] ?? 'importReasonTooLong')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {preview.issues_truncated && (
                    <p className="text-xs text-muted-foreground mt-2">{t('importMoreIssues')}</p>
                  )}
                </div>
              )}

              {preview.created === 0 && (
                <p className="text-sm text-muted-foreground">{t('importNothingToAdd')}</p>
              )}
            </>
          )}
        </div>

        <Button
          className="w-full mt-4"
          data-testid="customer-import-confirm"
          disabled={busy || !preview || preview.created === 0}
          onClick={() => void runImport()}
        >
          {t('importConfirm', { count: preview?.created ?? 0 })}
        </Button>
      </div>
    </div>
  );
}
