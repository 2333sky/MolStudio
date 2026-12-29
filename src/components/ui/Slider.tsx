import { Slider as AstryxSlider } from '@astryxdesign/core/Slider';

export interface SliderProps {
  label: string;
  value: number;
  onChange?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  isDisabled?: boolean;
  isLabelHidden?: boolean;
  formatValue?: (value: number) => string;
  valueDisplay?: 'tooltip' | 'text' | 'none';
  'data-testid'?: string;
}

export function Slider({
  label,
  value,
  onChange,
  min = 0,
  max = 1,
  step = 0.01,
  isDisabled,
  isLabelHidden = true,
  formatValue,
  valueDisplay = 'tooltip',
  'data-testid': testId,
}: SliderProps) {
  return (
    <div className="ms-ui-slider-wrap">
      <AstryxSlider
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        value={value}
        onChange={
          isDisabled
            ? undefined
            : (next: number | [number, number]) => {
                if (typeof next === 'number') onChange?.(next);
              }
        }
        min={min}
        max={max}
        step={step}
        isDisabled={isDisabled}
        formatValue={formatValue}
        valueDisplay={valueDisplay}
      />
    </div>
  );
}
