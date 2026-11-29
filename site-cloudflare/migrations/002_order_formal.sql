-- 002：订单增加 formal 列（对齐 Grabber）。
-- formal=1 正式收款（计入收入统计，不可删除，只能退款）；
-- formal=0 测试/友情赠送/投诉补偿/渠道批发/其他（金额记 0、不计收入、可删除）。
-- 既有行默认 formal=1（当前表为空，无历史数据风险）。
ALTER TABLE orders ADD COLUMN formal INTEGER NOT NULL DEFAULT 1;
