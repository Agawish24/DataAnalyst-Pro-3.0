const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

// GET /activity — recent collaboration activity across datasets the user can access
router.get('/activity', authenticate, async (req, res) => {
  try {
    // Only include datasets owned by the user (or all datasets for admins).
    const dsResult = await pool.query(
      `SELECT id FROM datasets WHERE uploaded_by=$1 OR $2='admin'`,
      [req.user.id, req.user.role]
    );
    const datasetIds = dsResult.rows.map(r => r.id);

    const comments = datasetIds.length
      ? await pool.query(
          `SELECT c.id, c.content, c.created_at, c.target_type, c.target_id,
                  u.name as user_name, u.role as user_role, 'comment' as activity_type
           FROM comments c LEFT JOIN users u ON c.user_id = u.id
           WHERE c.target_type='dataset' AND c.target_id = ANY($1)
           ORDER BY c.created_at DESC LIMIT 20`,
          [datasetIds]
        )
      : { rows: [] };

    // Shares are visible only to their creator or the intended recipient.
    // The schema stores the recipient's email in shared_with_email.
    const shares = await pool.query(
      `SELECT s.id, s.resource_type, s.resource_id, s.shared_with_email,
              s.permissions, s.created_at, 'share' as activity_type
       FROM shares s
       WHERE s.shared_by=$1
          OR LOWER(s.shared_with_email)=LOWER($2)
       ORDER BY s.created_at DESC LIMIT 10`,
      [req.user.id, req.user.email]
    );

    const activity = [...comments.rows, ...shares.rows]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 30);
    res.json(activity);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load collaboration activity' });
  }
});

// Alias: GET /:datasetId/comments → GET /comments/dataset/:datasetId
router.get('/:datasetId/comments', authenticate, async (req, res) => {
  try {
    const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [req.params.datasetId, req.user.id, req.user.role]);
    if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    const result = await pool.query(
      `SELECT c.*, u.name as user_name, u.role as user_role FROM comments c LEFT JOIN users u ON c.user_id=u.id
       WHERE c.target_type='dataset' AND c.target_id=$1 ORDER BY c.created_at ASC`,
      [req.params.datasetId]
    );
    res.json(result.rows.map(c => ({ ...c, replies: [] })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Alias: POST /:datasetId/comments → POST /comments
router.post('/:datasetId/comments', authenticate, async (req, res) => {
  try {
    const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [req.params.datasetId, req.user.id, req.user.role]);
    if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    const { content } = req.body;
    if (!content) return res.status(400).json({ error: 'Content required' });
    const result = await pool.query(
      'INSERT INTO comments (target_type, target_id, content, user_id) VALUES ($1,$2,$3,$4) RETURNING *',
      ['dataset', req.params.datasetId, content, req.user.id]
    );
    res.status(201).json({ ...result.rows[0], user_name: req.user.name, replies: [] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Comments
router.get('/comments/:targetType/:targetId', authenticate, async (req, res) => {
  try {
    // For dataset-scoped comments, verify dataset access
    if (req.params.targetType === 'dataset') {
      const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [req.params.targetId, req.user.id, req.user.role]);
      if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    }
    const result = await pool.query(
      `SELECT c.*, u.name as user_name, u.role as user_role FROM comments c LEFT JOIN users u ON c.user_id=u.id
       WHERE c.target_type=$1 AND c.target_id=$2 ORDER BY c.created_at ASC`,
      [req.params.targetType, req.params.targetId]
    );
    res.json(result.rows.map(c => ({ ...c, replies: [] })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/comments', authenticate, async (req, res) => {
  try {
    const { target_type, target_id, content } = req.body;
    if (!content) return res.status(400).json({ error: 'Content required' });
    // For dataset-scoped comments, verify dataset access
    if (target_type === 'dataset') {
      const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [target_id, req.user.id, req.user.role]);
      if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    }
    const result = await pool.query(
      'INSERT INTO comments (target_type, target_id, content, user_id) VALUES ($1,$2,$3,$4) RETURNING *',
      [target_type, target_id, content, req.user.id]
    );
    const comment = { ...result.rows[0], user_name: req.user.name, replies: [] };
    res.status(201).json(comment);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/comments/:id', authenticate, async (req, res) => {
  try {
    const { content, resolved } = req.body;
    // Verify comment ownership
    const commentCheck = await pool.query('SELECT target_type, target_id FROM comments WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!commentCheck.rows.length) return res.status(404).json({ error: 'Comment not found or access denied' });
    // For dataset-scoped comments, verify dataset access
    if (commentCheck.rows[0].target_type === 'dataset') {
      const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [commentCheck.rows[0].target_id, req.user.id, req.user.role]);
      if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    }
    const result = await pool.query(
      'UPDATE comments SET content=COALESCE($1,content), resolved=COALESCE($2,resolved), updated_at=NOW() WHERE id=$3 AND user_id=$4 RETURNING *',
      [content, resolved, req.params.id, req.user.id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/comments/:id', authenticate, async (req, res) => {
  try {
    // Verify comment ownership
    const commentCheck = await pool.query('SELECT target_type, target_id FROM comments WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!commentCheck.rows.length) return res.status(404).json({ error: 'Comment not found or access denied' });
    // For dataset-scoped comments, verify dataset access
    if (commentCheck.rows[0].target_type === 'dataset') {
      const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [commentCheck.rows[0].target_id, req.user.id, req.user.role]);
      if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    }
    await pool.query('DELETE FROM comments WHERE id=$1 AND (user_id=$2 OR $3=true)', [req.params.id, req.user.id, req.user.role === 'admin']);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Annotations
router.get('/annotations/:datasetId', authenticate, async (req, res) => {
  try {
    const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [req.params.datasetId, req.user.id, req.user.role]);
    if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    const result = await pool.query(
      `SELECT a.*, u.name as user_name FROM annotations a LEFT JOIN users u ON a.user_id=u.id WHERE a.dataset_id=$1 ORDER BY a.created_at DESC`,
      [req.params.datasetId]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/annotations', authenticate, async (req, res) => {
  try {
    const { dataset_id, row_index, column_name, content, annotation_type = 'note' } = req.body;
    // Verify dataset access
    const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [dataset_id, req.user.id, req.user.role]);
    if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    const result = await pool.query(
      'INSERT INTO annotations (dataset_id, row_index, column_name, content, annotation_type, user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [dataset_id, row_index, column_name, content, annotation_type, req.user.id]
    );
    res.status(201).json({ ...result.rows[0], user_name: req.user.name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/annotations/:id', authenticate, async (req, res) => {
  try {
    // Verify annotation ownership
    const annotationCheck = await pool.query('SELECT dataset_id FROM annotations WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!annotationCheck.rows.length) return res.status(404).json({ error: 'Annotation not found or access denied' });
    // Verify dataset access
    const dsCheck = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [annotationCheck.rows[0].dataset_id, req.user.id, req.user.role]);
    if (!dsCheck.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });
    await pool.query('DELETE FROM annotations WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Sharing
router.post('/share', authenticate, async (req, res) => {
  try {
    const { resource_type, resource_id, shared_with_email, permission = 'read' } = req.body;
    const email = typeof shared_with_email === 'string' ? shared_with_email.trim() : '';
    if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid recipient email is required' });
    }
    const user = await pool.query('SELECT id, email FROM users WHERE LOWER(email)=LOWER($1)', [email]);
    if (!user.rows.length) return res.status(404).json({ error: 'User not found' });

    // Verify the caller owns the resource being shared
    if (resource_type === 'dataset') {
      const ds = await pool.query('SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')', [resource_id, req.user.id, req.user.role]);
      if (!ds.rows.length) return res.status(403).json({ error: 'Not authorized to share this dataset' });
    }

    const result = await pool.query(
      `INSERT INTO shares (resource_type, resource_id, shared_by, shared_with_email, permissions)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,
      [resource_type, resource_id, req.user.id, user.rows[0].email, permission]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Revoke a share — only the share creator or dataset owner can revoke
router.delete('/shares/:resourceType/:resourceId/:sharedWithEmail', authenticate, async (req, res) => {
  try {
    // Express has already percent-decoded route parameters once. Do not decode again:
    // a second decode can corrupt valid addresses containing encoded characters.
    const { resourceType, resourceId } = req.params;
    const sharedWithEmail = typeof req.params.sharedWithEmail === 'string' ? req.params.sharedWithEmail.trim() : '';
    if (!sharedWithEmail || sharedWithEmail.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sharedWithEmail)) {
      return res.status(400).json({ error: 'A valid recipient email is required' });
    }
    // Verify the share exists and the caller is authorized
    const shareCheck = await pool.query(
      `SELECT s.*, d.uploaded_by FROM shares s
       LEFT JOIN datasets d ON s.resource_type='dataset' AND s.resource_id::text = d.id::text
       WHERE s.resource_type=$1 AND s.resource_id=$2 AND LOWER(s.shared_with_email)=LOWER($3)`,
      [resourceType, resourceId, sharedWithEmail]
    );
    if (!shareCheck.rows.length) return res.status(404).json({ error: 'Share not found' });
    const share = shareCheck.rows[0];
    const isShareCreator = share.shared_by === req.user.id;
    const isDatasetOwner = share.uploaded_by === req.user.id;
    const isAdmin = req.user.role === 'admin';
    if (!isShareCreator && !isDatasetOwner && !isAdmin) {
      return res.status(403).json({ error: 'Not authorized to revoke this share' });
    }
    await pool.query(
      'DELETE FROM shares WHERE resource_type=$1 AND resource_id=$2 AND LOWER(shared_with_email)=LOWER($3)',
      [resourceType, resourceId, sharedWithEmail]
    );
    res.json({ message: 'Share revoked' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/shares/:resourceType/:resourceId', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.*, u.name as shared_with_name FROM shares s LEFT JOIN users u ON LOWER(u.email)=LOWER(s.shared_with_email)
       WHERE s.resource_type=$1 AND s.resource_id=$2 AND s.shared_by=$3`,
      [req.params.resourceType, req.params.resourceId, req.user.id]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
