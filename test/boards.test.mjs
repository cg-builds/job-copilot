import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardsIn } from '../src/boards.mjs';

test('apply links and links in the text name Greenhouse, Lever and Ashby boards', () => {
  const found = boardsIn({
    applyUrl: 'https://jobs.ashbyhq.com/quillworks.ai/7b75-apply',
    url: 'https://remoteok.com/remote-jobs/1',
    text: [
      'Apply: https://boards.greenhouse.io/embed/job_app?token=1&for=orchardnine.',
      'Or https://job-boards.greenhouse.io/harborline/jobs/4204352009 and https://jobs.lever.co/kettlewell/a36f.',
      'EU: https://jobs.eu.lever.co/euco/1 and https://job-boards.eu.greenhouse.io/euboard/jobs/1',
      'Again: https://jobs.ashbyhq.com/Quillworks.ai and https://boards.greenhouse.io/embed/job_board',
    ].join('\n'),
  });
  assert.deepEqual(found, [
    { source: 'greenhouse', board: 'orchardnine' },
    { source: 'greenhouse', board: 'harborline' },
    { source: 'lever', board: 'kettlewell' },
    { source: 'ashby', board: 'quillworks.ai' },
  ]);
  assert.deepEqual(boardsIn({ text: 'No links here.' }), []);
});
