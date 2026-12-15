-- Only replace the original built-in filter. Preserve user-edited filters.
UPDATE "banks"
SET "emailSubjectPattern" = '信用卡帳單', "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'chb'
  AND "isBuiltin" = true
  AND "emailSenderPattern" = 'service@bill.chb.com.tw'
  AND "emailSubjectPattern" = '綜合對帳單';
