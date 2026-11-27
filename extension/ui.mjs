export const message = (key, substitutions) => chrome.i18n.getMessage(key, substitutions);

export function localize() {
  document.documentElement.lang = 'en';
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = message(element.dataset.i18n);
  }
}
