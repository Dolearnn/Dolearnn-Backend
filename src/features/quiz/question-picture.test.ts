import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pictureType, svgToPng, toPictureBlock } from './question-picture';
import { splitReview } from './quiz-ai.service';

const svg = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">${inner}</svg>`;

test('SVG diagrams become PNG, with their labels drawn', () => {
  const blank = svgToPng(svg(''));
  const label = svgToPng(svg('<text x="20" y="60" font-family="Arial, Helvetica, sans-serif" font-size="30">10 Ω θ₁</text>'));
  assert.equal(pictureType(label), 'image/png');
  // With no usable font the text is silently left out and the two match.
  assert.ok(label.length > blank.length + 500, `${label.length} against ${blank.length}`);
});

test('pictures are recognised by their contents', () => {
  assert.equal(pictureType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(pictureType(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(pictureType(Buffer.from(svg(''))), 'svg');
  assert.equal(pictureType(Buffer.from('<!DOCTYPE html><html><svg></svg></html>')), null);
  assert.equal(toPictureBlock(Buffer.from('Not found')), null);
});

test('the line for staff never reaches the student', () => {
  assert.deepEqual(splitReview('Answer: B.\nSteps: 1. x\n\nREVIEW: The key looks wrong.\nIt should be C.'), {
    body: 'Answer: B.\nSteps: 1. x',
    review: 'The key looks wrong.\nIt should be C.',
  });
  assert.deepEqual(splitReview('Answer: B.\n\nNote: The diagram is not visible to me.'), {
    body: 'Answer: B.',
    review: 'The diagram is not visible to me.',
  });
  assert.deepEqual(splitReview('Answer: B.'), { body: 'Answer: B.', review: null });
});
