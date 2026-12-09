export const NOTIFICATION_CHANNEL_LABELS: Record<string, string> = {
  telegram: 'Telegram',
  calendar: 'Google Calendar',
}

export const DEFAULT_NOTIFICATION_RULES = [
  { name: '到期前3天提醒', daysBefore: 3, timeOfDay: '09:00', channels: ['telegram'] },
  { name: '到期當天提醒', daysBefore: 0, timeOfDay: '09:00', channels: ['telegram', 'calendar'] },
]

export interface BankPreset {
  code: string
  name: string
  emailSender: string
  emailSubject: string
  passwordHint: string
}

export const BANK_PRESETS: BankPreset[] = [
  { code: 'esun', name: '玉山銀行', emailSender: 'estatement@esunbank.com', emailSubject: '信用卡電子帳單', passwordHint: '無密碼（留空）' },
  { code: 'yuanta', name: '元大銀行', emailSender: 'YuantaBank@estmt.com.tw', emailSubject: '信用卡電子帳單', passwordHint: '身分證字號' },
  { code: 'ctbc', name: '中國信託', emailSender: 'ebill@estats.ctbcbank.com', emailSubject: '中國信託信用卡電子帳單', passwordHint: '身分證字號' },
  { code: 'taishin', name: '台新銀行', emailSender: 'webmaster@bhurecv.taishinbank.com.tw', emailSubject: '台新信用卡電子帳單', passwordHint: '身分證字號後2碼+生日月日4碼' },
  { code: 'sinopac', name: '永豐銀行', emailSender: 'ebillservice@newebill.banksinopac.com.tw', emailSubject: '永豐銀行信用卡', passwordHint: '身分證字號' },
  { code: 'ubot', name: '聯邦銀行', emailSender: 'estatement@ebillv2.card.ubot.com.tw', emailSubject: '聯邦銀行信用卡電子帳單', passwordHint: '身分證字號' },
  { code: 'cathay', name: '國泰世華', emailSender: 'service@pxbillrc01.cathaybk.com.tw', emailSubject: '國泰世華銀行信用卡', passwordHint: '身分證字號' },
  { code: 'hsbc_tw', name: '滙豐銀行（台灣）', emailSender: 'cards@estatements.hsbc.com.tw', emailSubject: '信用卡帳單', passwordHint: '身分證字號' },
  { code: 'dbs', name: '星展銀行（台灣）', emailSender: 'eservicetw@dbs.com', emailSubject: '信用卡電子對帳單', passwordHint: '身分證字號後4碼+生日月日4碼' },
  { code: 'chb', name: '彰化銀行', emailSender: 'service@bill.chb.com.tw', emailSubject: '綜合對帳單', passwordHint: '身分證字號' },
  { code: 'fubon', name: '台北富邦', emailSender: 'rs@cf.taipeifubon.com.tw', emailSubject: '信用卡帳單', passwordHint: '身分證字號' },
]
