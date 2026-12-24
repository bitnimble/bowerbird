import * as stylex from '@stylexjs/stylex';
import { createContext, useContext, type ReactNode } from 'react';
import { font } from './tokens.stylex';

export const headingStyles = stylex.create({
  base: {
    fontFamily: font.display,
    fontWeight: 600,
    letterSpacing: '-0.01em',
    marginTop: 0,
    marginInline: 0,
    marginBottom: '8px',
  },
  h2: {
    fontSize: '18.7px',
  },
  inline: {
    marginBottom: 0,
  },
});

/** True inside a row that already holds the space under itself, such as a `PageHead`. */
export const HeadingInRow = createContext(false);

export function Heading({
  style,
  children,
}: {
  style?: stylex.StyleXStyles;
  children: ReactNode;
}): JSX.Element {
  const inRow = useContext(HeadingInRow);
  return (
    <h2
      {...stylex.props(headingStyles.base, headingStyles.h2, inRow && headingStyles.inline, style)}
    >
      {children}
    </h2>
  );
}
