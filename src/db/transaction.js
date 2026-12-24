export async function transaction(pool, work) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      broken = rollbackError;
      console.error('[PostgreSQL] Rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

// Serializes changes per device without blocking foreign-key checks from incoming logs.
export async function lockDevice(client, deviceId) {
  const result = await client.query('SELECT 1 FROM devices WHERE device_id = $1 FOR NO KEY UPDATE', [deviceId]);
  return result.rowCount === 1;
}
