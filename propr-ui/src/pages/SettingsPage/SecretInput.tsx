import { useState, type ChangeEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface SecretInputProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  className: string;
  placeholder?: string;
  maxLength?: number;
  rows?: number;
}

/** Keep pasted credentials out of password autofill, even while they are masked. */
export default function SecretInput({ id, label, value, onChange, className, placeholder, maxLength, rows }: SecretInputProps) {
  const [visible, setVisible] = useState(false);
  const action = `${visible ? 'Hide' : 'Show'} ${label}`;
  const field = {
    id,
    value,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (!event.target.value) setVisible(false);
      onChange(event.target.value);
    },
    className: `${className} w-full pr-10 ${visible ? '' : '[&:not(:placeholder-shown)]:[-webkit-text-security:disc]'}`,
    placeholder,
    maxLength,
    autoComplete: 'off',
    autoCapitalize: 'off',
    spellCheck: false,
    'data-1p-ignore': '',
    'data-lpignore': 'true',
    'data-bwignore': '',
  } as const;

  return (
    <div className="relative min-w-0 flex-1">
      {rows ? <textarea {...field} rows={rows} /> : <input {...field} type="text" />}
      <button
        type="button"
        onClick={() => setVisible(!visible)}
        aria-controls={id}
        aria-label={action}
        title={action}
        className={`absolute right-2 flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:text-slate-800 focus-visible:outline-primary-500 ${rows ? 'top-1' : 'top-1/2 -translate-y-1/2'}`}
      >
        {visible ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
      </button>
    </div>
  );
}
