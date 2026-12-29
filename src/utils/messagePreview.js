const MAX_PREVIEW_LENGTH = 512;

/**
 * Limit only the raw list preview, after collapsing whitespace.
 * @param {string} displayText
 * @returns {string}
 */
export const formatMessagePreviewText = (displayText) => {
  const text = displayText.replace(/\s+/g, " ").trim();
  if (text.length <= MAX_PREVIEW_LENGTH) return text;

  // Count code points but slice at a UTF-16 offset to keep surrogate pairs intact.
  let end = 0;
  for (let count = 0; count < MAX_PREVIEW_LENGTH && end < text.length; count++) {
    end += text.codePointAt(end) > 0xffff ? 2 : 1;
  }
  return end < text.length ? `${text.slice(0, end)}...` : text;
};
