// The capture planner, COS write guard and lightweight release probe share this policy.
module.exports = Object.freeze({
  archiveBytes: 4 * 1024 * 1024,
  maxArchiveImages: 32,
  maxArchivedImageBytes: 768 * 1024,
  minArchivedImageBytes: 1024,
});
