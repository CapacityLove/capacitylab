-- Границы SLO стали списком: пары полей `latencyPercentile`/`latencyMaxMs`, `firstEvent…` и
-- остальные → `bounds: [{metric, percentile, maxMs}]`. Планы, вынесенные в R2, SQL не достаёт: перед влитием таких
-- запланированных запусков не было. Условие с `bounds` не меняется: файл можно выполнить ещё раз для строк, которые старый
-- Worker записал уже после миграции.
UPDATE `runs` SET `spec` = json_set(`spec`, '$.stop_conditions.conditions', (
  SELECT json_group_array(json(CASE WHEN json_type(c.value, '$.bounds') IS NOT NULL THEN c.value ELSE json_set(
    json_remove(c.value, '$.latencyPercentile', '$.latencyMaxMs', '$.firstEventPercentile', '$.firstEventMaxMs', '$.firstTextPercentile', '$.firstTextMaxMs', '$.firstToolPercentile', '$.firstToolMaxMs', '$.tpotPercentile', '$.tpotMaxMs', '$.turnPercentile', '$.turnMaxMs', '$.replyPercentile', '$.replyMaxMs'),
    '$.bounds', (
      SELECT json_group_array(json_object(
        'metric', m.value ->> 0,
        'percentile', json_extract(c.value, '$.' || (m.value ->> 1) || 'Percentile'),
        'maxMs', json_extract(c.value, '$.' || (m.value ->> 1) || 'MaxMs')
      ))
      FROM json_each('[["latency","latency"],["first_event","firstEvent"],["first_text","firstText"],["first_tool","firstTool"],["tpot","tpot"],["turn","turn"],["reply","reply"]]') AS m
      WHERE json_extract(c.value, '$.' || (m.value ->> 1) || 'Percentile') IS NOT NULL
    )
  ) END))
  FROM json_each(`runs`.`spec`, '$.stop_conditions.conditions') AS c
)) WHERE json_extract(`spec`, '$.stop_conditions.conditions') IS NOT NULL;--> statement-breakpoint
UPDATE `scheduled_runs` SET `request` = json_set(`request`, '$.spec.stopConditions.conditions', (
  SELECT json_group_array(json(CASE WHEN json_type(c.value, '$.bounds') IS NOT NULL THEN c.value ELSE json_set(
    json_remove(c.value, '$.latencyPercentile', '$.latencyMaxMs', '$.firstEventPercentile', '$.firstEventMaxMs', '$.firstTextPercentile', '$.firstTextMaxMs', '$.firstToolPercentile', '$.firstToolMaxMs', '$.tpotPercentile', '$.tpotMaxMs', '$.turnPercentile', '$.turnMaxMs', '$.replyPercentile', '$.replyMaxMs'),
    '$.bounds', (
      SELECT json_group_array(json_object(
        'metric', m.value ->> 0,
        'percentile', json_extract(c.value, '$.' || (m.value ->> 1) || 'Percentile'),
        'maxMs', json_extract(c.value, '$.' || (m.value ->> 1) || 'MaxMs')
      ))
      FROM json_each('[["latency","latency"],["first_event","firstEvent"],["first_text","firstText"],["first_tool","firstTool"],["tpot","tpot"],["turn","turn"],["reply","reply"]]') AS m
      WHERE json_extract(c.value, '$.' || (m.value ->> 1) || 'Percentile') IS NOT NULL
    )
  ) END))
  FROM json_each(`scheduled_runs`.`request`, '$.spec.stopConditions.conditions') AS c
)) WHERE json_extract(`request`, '$.spec.stopConditions.conditions') IS NOT NULL;
