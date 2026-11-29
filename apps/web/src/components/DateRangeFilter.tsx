import { useState, type FormEvent } from 'react';
import { addDays, validDay, type Window } from '../data/chartScript';

export function DateRangeFilter({
  label,
  initialRange,
  onApply,
  className,
}: {
  label: string;
  initialRange?: Window;
  onApply: (range: Window) => void;
  className?: string;
}) {
  const [error, setError] = useState('');

  function applyDates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const startDay = fields.get('startDay');
    const lastDay = fields.get('lastDay');
    if (!validDay(startDay) || !validDay(lastDay) || lastDay < startDay) {
      setError('请选择有效的开始和结束日期，结束日期须在开始日期当天或之后。');
      return;
    }
    const endDay = addDays(lastDay, 1);
    if (!validDay(endDay)) {
      setError('结束日期超出支持范围。');
      return;
    }
    setError('');
    onApply({ startDay, endDay });
  }

  return (
    <form
      onSubmit={applyDates}
      onChange={() => setError('')}
      className={className}
      aria-label={label}
    >
      <div className="flex flex-wrap items-end gap-2">
        <label className="dc-field min-w-0">
          开始时间
          <input
            className="dc-control"
            type="date"
            name="startDay"
            defaultValue={initialRange?.startDay}
            required
          />
        </label>
        <label className="dc-field min-w-0">
          结束时间
          <input
            className="dc-control"
            type="date"
            name="lastDay"
            defaultValue={initialRange && addDays(initialRange.endDay, -1)}
            required
          />
        </label>
        <button type="submit" className="dc-btn min-h-10">
          查询
        </button>
      </div>
      {error && (
        <p className="mt-2 text-sm text-down" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
