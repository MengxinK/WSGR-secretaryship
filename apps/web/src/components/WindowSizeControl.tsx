import { useEffect, useState } from 'react';
import type { PetState } from '../pet';

const SIZES: Array<{ value: PetState['windowSize']; label: string }> = [
  { value: 'small', label: '小' },
  { value: 'medium', label: '中' },
  { value: 'large', label: '大' },
];

/** 桌宠窗口尺寸（只有 Electron 里才有意义） */
export function WindowSizeControl(): JSX.Element | null {
  const api = window.secretaryship;
  const [state, setState] = useState<PetState | null>(null);

  useEffect(() => {
    if (!api) return;
    void api.getState().then(setState);
    return api.onState(setState);
  }, [api]);

  if (!api) return null;

  return (
    <div>
      <div className="preset-row">
        {SIZES.map((size) => (
          <button
            key={size.value}
            type="button"
            className={`btn btn--chip${state?.windowSize === size.value ? ' is-active' : ''}`}
            onClick={() => void api.setWindowSize(size.value).then(setState)}
          >
            {size.label}
          </button>
        ))}
      </div>
    </div>
  );
}
