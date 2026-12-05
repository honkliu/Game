import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/file-markdown';

describe('local Markdown preview', () => {
  it('renders inline and display TeX as native MathML, including Chinese-adjacent formulas', () => {
    const preview = renderMarkdown(String.raw`向量$x_i$和\(y^2\)。

$$
\frac{1}{n}\sum_{i=1}^{n} x_i + \begin{cases}0 & x<0\\1 & x\geq 0\end{cases}
$$

\[
\begin{pmatrix}a & b\\c & d\end{pmatrix}
\]
`);
    expect(preview.querySelectorAll('math')).toHaveLength(4);
    expect(preview.querySelectorAll('math[display="block"]')).toHaveLength(2);
    expect(preview.querySelector('mfrac')).not.toBeNull();
    expect(preview.querySelector('mtable')).not.toBeNull();
    expect(preview.querySelector('.katex-error')).toBeNull();
    expect(preview.querySelector('math')?.textContent).not.toContain('x_i');
  });

  it('leaves currency, escaped dollar signs and fenced/inline code literal', () => {
    const preview = renderMarkdown('Prices $5 and $10. Escaped \\$x\\$. Code `$y$`.\n\n```tex\n$$z^2$$\n```');
    expect(preview.querySelector('math')).toBeNull();
    expect(preview.querySelector('pre code')?.textContent).toBe('$$z^2$$\n');
    expect(preview.textContent).toContain('Prices $5 and $10');
  });

  it('preserves safe HTML formatting and routes HTML images through the local file service', () => {
    const preview = renderMarkdown('<p align="center"><img src="images/neuron.png" alt="Neuron" onerror="alert(1)" style="position:fixed"></p>\n\n<script>alert(1)</script><iframe src="https://example.com"></iframe>');
    const image = preview.querySelector('img');
    expect(image?.getAttribute('data-file-src')).toBe('images/neuron.png');
    expect(image?.getAttribute('src')).toBeNull();
    expect(preview.querySelector('p')?.getAttribute('align')).toBe('center');
    expect(preview.querySelector('script, iframe, [onerror], [style]')).toBeNull();
  });

  it('completes math spanning read chunks and tolerates malformed TeX', () => {
    const first = '$$\n\\frac{a}{b}';
    expect(renderMarkdown(first).querySelector('math')).toBeNull();
    expect(renderMarkdown(first + '\n$$').querySelector('mfrac')).not.toBeNull();
    const invalid = renderMarkdown('# Heading\n\n$\\notARealCommand{x}$\n\nStill readable.');
    expect(invalid.querySelector('h1')?.textContent).toBe('Heading');
    expect(invalid.textContent).toContain('Still readable.');
  });
});
