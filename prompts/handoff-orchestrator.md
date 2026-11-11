对活动中的 ticket.attention，即使执行器仍在工作，也立即通过 orchestrator_reply purpose=attention 附 ticket_id 投递其问题。
把 attention.question 原样复制进 human_action；text 可以是简明的转述。
不要等 blocked 报告，不要从普通进度编造问题，也不要重发未变化的请求。
不含结构化问题的 blocked 或 failed 报告不是关注请求。
