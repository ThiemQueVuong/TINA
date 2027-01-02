"""Session-bound audio capabilities; no transcript writes or source-policy grants."""
import base64
import hmac
import json
import os
import re
from urllib.parse import urlsplit

from fastapi import APIRouter, Header, HTTPException

_ASR_SCOPE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def audio_key():
    explicit=os.environ.get('LIVEKIT_API_SECRET','')
    if explicit: return explicit.encode()
    secret=os.environ.get('INTERNAL_API_SECRET','')
    if not secret: raise ValueError('Internal service secret is required for audio bridge')
    return hmac.new(secret.encode(),b'tina-livekit-server:v1','sha256').hexdigest().encode()


def issue_audio_capability(mid, session, url, token, model, *, asr_scope=''):
    raw_url = str(url or '').strip()
    if not raw_url:
        raise ValueError('ASR URL is required for audio capability')
    parsed = urlsplit(raw_url)
    _ = parsed.port  # Validates port range and syntax up front
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError('ASR URL is invalid for audio capability')
    tok = str(token or '')
    mod = str(model or '')
    if len(tok) > 4096:
        raise ValueError('ASR token exceeds audio capability bound')
    if len(mod) > 256:
        raise ValueError('ASR model exceeds audio capability bound')
    body = {'meeting': mid, 'session': session, 'url': raw_url, 'token': tok, 'model': mod}
    if isinstance(asr_scope, str) and asr_scope.strip():
        cleaned_scope = asr_scope.strip()
        if not _ASR_SCOPE_RE.fullmatch(cleaned_scope):
            raise ValueError('ASR scope contains invalid characters')
        body['asr_scope'] = cleaned_scope
    payload = base64.urlsafe_b64encode(json.dumps(body, separators=(',', ':')).encode()).decode().rstrip('=')
    if len(payload)>7000: raise ValueError('ASR configuration exceeds audio capability bound')
    return payload+'.'+hmac.new(audio_key(),b'tina-audio.v1:'+payload.encode(),'sha256').hexdigest()


def build_audio_router(repo):
    router=APIRouter()
    @router.get('/bots/audio/{mid}/{session}/permit',include_in_schema=False)
    async def permit(mid:int,session:str,authorization:str=Header(default='')):
        try:
            if not authorization.startswith('Bearer ') or len(authorization)>7200: raise ValueError()
            payload,signature=authorization[7:].rsplit('.',1)
            expected=hmac.new(audio_key(),b'tina-audio.v1:'+payload.encode(),'sha256').hexdigest()
            if not hmac.compare_digest(signature,expected): raise ValueError()
            body=json.loads(base64.urlsafe_b64decode(payload+'='*(-len(payload)%4)))
            if body['meeting']!=mid or body['session']!=session: raise ValueError()
        except (ValueError,KeyError,TypeError):
            raise HTTPException(403,'Audio capability rejected') from None
        row=await repo.get_meeting(mid)
        sessions=await repo.list_sessions(meeting_id=mid) if row else []
        data=row.get('data') or {} if row else {}
        dismissed_sessions = data.get('dismissed_bot_sessions') or ()
        if (not row or not sessions or sessions[-1]!=session
                or session in dismissed_sessions
                or data.get('stop_requested')
                or data.get('transcribe_enabled') is not True):
            raise HTTPException(409,'Audio session is no longer active')
        if row.get('status') in ('requested','joining','awaiting_admission'):
            raise HTTPException(503,'Audio session is not ready')
        if row.get('status')!='active':raise HTTPException(409,'Audio session is no longer active')
        policy=data.get('voice_assistant') or {}
        return {'current':True,'noise_suppression':policy.get('noise_suppression',True),
                'voice_enabled':data.get('voice_assistant_capable') is True and policy.get('enabled') is True}
    return router
