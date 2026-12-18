//! A single SQLite write transaction covers both the event and its head.
use super::{SqliteAgentStore, SqliteConn, SqliteStmt};
use ds_runtime::RuntimeError;
use ds_runtime::model_archive::{Append, DecisionEvent, DecisionTrace, Link, Read, Row};
use std::ops::Deref;

fn bind(q: &mut SqliteStmt<'_>, tenant: &str, agent: &str, run: &str) -> Result<(), RuntimeError> {
    q.bind_text(1, tenant)?;
    q.bind_text(2, agent)?;
    q.bind_text(3, run)
}

impl<C: Deref<Target = SqliteConn> + Send> SqliteAgentStore<C> {
    fn archive_row(&self, q: &SqliteStmt<'_>) -> Result<Row, RuntimeError> {
        Ok(Row {
            seq: q.col_i64(0) as usize,
            key: q.col_text(1),
            digest: q.col_text(2),
            entry: self.decode_json(q, 3)?,
        })
    }

    pub(super) fn append_archive_event(&self, event: DecisionEvent) -> Result<(), RuntimeError> {
        let key = event.key()?;
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let scope =
            |q: &mut SqliteStmt<'_>| bind(q, &event.tenant_id, &event.agent_id, &event.run_id);
        let head = {
            let mut q = conn.prepare(
                "SELECT head_blob FROM decision_heads
                WHERE tenant_id=?1 AND agent_id=?2 AND run_id=?3",
            )?;
            scope(&mut q)?;
            q.step_row()?.then(|| self.decode_json(&q, 0)).transpose()?
        };
        let tail = {
            let mut q = conn.prepare(
                "SELECT seq,digest FROM decision_events
                WHERE tenant_id=?1 AND agent_id=?2 AND run_id=?3 ORDER BY seq DESC LIMIT 1",
            )?;
            scope(&mut q)?;
            q.step_row()?.then(|| Link {
                seq: q.col_i64(0) as usize,
                digest: q.col_text(1),
            })
        };
        let existing = {
            let mut q = conn.prepare(
                "SELECT seq,event_key,digest,event_blob FROM decision_events
                WHERE tenant_id=?1 AND agent_id=?2 AND run_id=?3 AND event_key=?4",
            )?;
            scope(&mut q)?;
            q.bind_text(4, &key)?;
            q.step_row()?.then(|| self.archive_row(&q)).transpose()?
        };
        if let Some(write) = (Append {
            head,
            tail,
            existing,
            event,
        })
        .plan()?
        {
            let row = write.entry;
            let scope = |q: &mut SqliteStmt<'_>| {
                bind(
                    q,
                    &row.event.tenant_id,
                    &row.event.agent_id,
                    &row.event.run_id,
                )
            };
            let mut put = conn.prepare(
                "INSERT INTO decision_events
                (tenant_id,agent_id,run_id,seq,event_key,digest,event_blob)
                VALUES(?1,?2,?3,?4,?5,?6,?7)",
            )?;
            scope(&mut put)?;
            put.bind_i64(4, row.seq as i64)?;
            put.bind_text(5, &row.key)?;
            put.bind_text(6, &row.digest)?;
            self.bind_encoded_json(&mut put, 7, Some(&serde_json::json!(row)))?;
            put.step_done()?;
            let mut up = conn.prepare(
                "INSERT INTO decision_heads(tenant_id,agent_id,run_id,head_blob)
                VALUES(?1,?2,?3,?4)
                ON CONFLICT(tenant_id,agent_id,run_id) DO UPDATE SET head_blob=excluded.head_blob",
            )?;
            scope(&mut up)?;
            self.bind_encoded_json(&mut up, 4, Some(&serde_json::json!(write.head)))?;
            up.step_done()?;
        }
        tx.commit()
    }

    pub(super) fn read_archive(
        &self,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Option<DecisionTrace>, RuntimeError> {
        let conn = self.lock_conn()?;
        // A single statement provides a consistent read without a write lock.
        // The head uses reserved sequence zero. Orphaned events remain visible.
        let mut q = conn.prepare(
            "SELECT 0 AS seq,NULL,NULL,head_blob FROM decision_heads
                WHERE tenant_id=?1 AND agent_id=?2 AND run_id=?3
            UNION ALL
            SELECT seq,event_key,digest,event_blob FROM decision_events
                WHERE tenant_id=?1 AND agent_id=?2 AND run_id=?3 ORDER BY seq",
        )?;
        bind(&mut q, tenant_id, agent_id, run_id)?;
        let mut rows = Vec::new();
        let mut head = None;
        while q.step_row()? {
            if q.col_i64(0) == 0 {
                head = Some(self.decode_json(&q, 3)?);
            } else {
                rows.push(self.archive_row(&q)?);
            }
        }
        drop(q);
        drop(conn);
        Read {
            tenant_id: tenant_id.into(),
            agent_id: agent_id.into(),
            run_id: run_id.into(),
            head,
            rows,
        }
        .verify()
    }
}
