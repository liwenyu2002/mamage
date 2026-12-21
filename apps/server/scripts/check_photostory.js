#!/usr/bin/env node
const { checkPhotoStory } = require('../lib/photostory');

checkPhotoStory().then(result => {
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}).catch(() => {
  console.error('PhotoStory check failed. Verify the MaMage OIDC configuration.');
  process.exitCode = 1;
});
