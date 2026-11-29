export function MethodArrow({ direction = 'right' }: { direction?: 'right' | 'up-right' | 'down-right' }) {
  const path = {
    right: 'M4 10h12m-5-5 5 5-5 5',
    'up-right': 'M5 15 15 5M5 5h10v10',
    'down-right': 'm5 5 10 10M5 15h10V5',
  }[direction]
  return <svg className="method-arrow" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={path} /></svg>
}
