import { createElement, forwardRef, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from 'react';

/** SVG alt elemanları: [etiket, öznitelikler]. */
export type IconNode = ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>;

export interface IconData {
  /** Lucide ikon adı (kebab-case); `lucide-<ad>` sınıfı olarak eklenir. */
  name: string;
  node: IconNode;
}

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'ref'> {
  /** Genişlik ve yükseklik (varsayılan 24). */
  size?: number | string;
  /** Çizgi rengi (varsayılan currentColor). */
  color?: string;
  strokeWidth?: number | string;
  /** Çizgi kalınlığını boyuttan bağımsız tutar. */
  absoluteStrokeWidth?: boolean;
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

const VIEWBOX_SIZE = 24;

/** Erişilebilir ad verilmişse ikon ekran okuyuculardan gizlenmez. */
function hasA11yProp(props: Record<string, unknown>): boolean {
  return Object.keys(props).some(
    (prop) => prop.startsWith('aria-') || prop === 'role' || prop === 'title',
  );
}

/**
 * lucide-react ile aynı çıktıyı üreten ikon bileşeni oluşturur (aynı sınıflar,
 * öznitelikler ve varsayılanlar), ama paketin kendisine ihtiyaç duymaz.
 */
export function createIcon(data: IconData, displayName: string): IconComponent {
  const Component = forwardRef<SVGSVGElement, IconProps>(
    (
      {
        size = VIEWBOX_SIZE,
        color = 'currentColor',
        strokeWidth = 2,
        absoluteStrokeWidth = false,
        className,
        children,
        ...rest
      },
      ref,
    ) => {
      const calculatedStrokeWidth = absoluteStrokeWidth
        ? (Number(strokeWidth) * VIEWBOX_SIZE) / Number(size)
        : strokeWidth;

      const classes = ['lucide', `lucide-${data.name}`, ...(className ?? '').split(' ')]
        .filter((name, index, all) => name.trim() !== '' && all.indexOf(name) === index)
        .join(' ');

      return createElement(
        'svg',
        {
          ref,
          xmlns: 'http://www.w3.org/2000/svg',
          width: size,
          height: size,
          viewBox: `0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`,
          fill: 'none',
          stroke: color,
          strokeWidth: calculatedStrokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className: classes,
          ...(!children && !hasA11yProp(rest) && { 'aria-hidden': 'true' }),
          ...rest,
        },
        ...data.node.map(([tag, attrs], index) => createElement(tag, { key: index, ...attrs })),
        children,
      );
    },
  );

  Component.displayName = displayName;
  return Component;
}
