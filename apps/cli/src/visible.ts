/** Show control and invisible characters, so text cannot hide part of itself. */
export function visible(text: string): string {
  return text.replace(/[^\P{C}\n\t]/gu, escaped);
}

/** The same for something that is one line, and must not look like more. */
export function visibleLine(text: string): string {
  return text.replace(/\p{C}|[^\P{Z} ]|\p{Default_Ignorable_Code_Point}/gu, escaped);
}

const escaped = (character: string): string => `\\u{${character.codePointAt(0)!.toString(16)}}`;
