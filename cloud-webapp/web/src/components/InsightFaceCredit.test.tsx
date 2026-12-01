import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InsightFaceCredit } from './InsightFaceCredit.js';
import { Footer } from './Footer.js';

// The buffalo_l fee waiver (2026-12-01 → 2027-11-30) is conditional on this
// exact credit: "Powered by InsightFace" linking to https://www.insightface.ai/.
describe('InsightFaceCredit', () => {
  it('reads "Powered by InsightFace" and links to insightface.ai', () => {
    render(<InsightFaceCredit />);
    const link = screen.getByRole('link', { name: 'Powered by InsightFace' });
    expect(link.getAttribute('href')).toBe('https://www.insightface.ai/');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('is in the app-wide footer, so every page carries it', () => {
    render(<Footer />);
    expect(screen.getByRole('link', { name: 'Powered by InsightFace' })).toBeTruthy();
  });
});
