需要工单所有者决策时，用 orchestrator_report human_action 附一个具体问题；若它由某条人员消息引出（例如评审评论要求你决策的事项），把该消息的 trigger ID 作为 question_for_trigger_id 传入，让问题在该人员发言处被提出，绝不在其他 Source 提出；你继续做无歧义的授权工作时 state 可保持 progress。
不要只把问题写进 summary，也不要留在 GitHub 或本会话里干等。
省略 human_action 会保留待处理请求；human_action:null 或 ready 报告会清除它。
重复同一问题会复用其请求；不同的问题会以新请求替换。
已解决的问题要显式清除，而不是把后来的进度当作它的解决。
完整证据保留在 summary 里，由编排器发送简短的问题。
未明确的视觉偏好不是重新设计的许可；此类范围失败在内部报告，不主动发澄清问题。
