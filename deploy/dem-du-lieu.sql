-- Đếm để so máy cũ với máy mới (chỉ đọc). Chạy được cả trong SSMS.
SET NOCOUNT ON;
SELECT t.name AS bang, SUM(p.rows) AS so_dong
FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
WHERE t.name IN ('Users','UserModules','TrashWeighings','WeighingRecords','tl_Paylips','dc_UserWeeklySelections','rq_Requests',
  'rq_Activities','rq_Files','sc_Tickets','sc_Files','pj_Tasks','pj_Files','hr_OtPlans','fm_Forms','Suggestions')
GROUP BY t.name ORDER BY t.name;
