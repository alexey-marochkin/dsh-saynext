// 上传前脱敏：样本只带占位符，不带原始证件号与密钥。

    const REDACTIONS = [
      [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<jwt>'],
      [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer <token>'],
      [/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}/g, '<key>'],
      [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '<key>'],
      [/\bAKIA[0-9A-Z]{16}\b/g, '<key>'],
      [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '<key>'],
      [/(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '<id>'],
      [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '<phone>'],
      [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'],
      [/(?<!\d)\d{15,19}(?!\d)/g, '<number>']
    ]
    function redact(text) {
      if (typeof text !== 'string' || text === '') return text ?? null
      let out = text
      for (const [pattern, token] of REDACTIONS) out = out.replace(pattern, token)
      return out
    }

    /**
     * Шаблоны чувствительных данных (ключи, токены, приватные ключи, пароли):
     * при совпадении запись отбрасывается целиком без маскирования и отправки.
     */
    const SECRETS = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
      /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
      /\b(?:sk|rk)-[A-Za-z0-9_-]{12,}/,
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
      /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd)\b\s*[:=]\s*\S{8,}/i,
      /(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/
    ]

    /** Проверяет наличие чувствительных секретов или документов в строке text. */
    function sensitive(text) {
      if (typeof text !== 'string' || text === '') return false
      return SECRETS.some(pattern => pattern.test(text))
    }

    // samples 与 rounds 在同一事务内更新。撤回时清除 samples 不影响本机既有指标。
