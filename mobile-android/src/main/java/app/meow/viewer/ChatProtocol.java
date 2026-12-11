package app.meow.viewer;

import org.json.*;
import java.util.*;

/** Text-only, non-streaming variant of Work's OpenAI chat-completions transport. */
final class ChatProtocol {
    static final String MODELS="/api/v1/agent/me", COMPLETIONS="/v1/chat/completions";
    static ArrayList<String> modelIds(JSONObject response)throws JSONException {
        JSONObject data=response.optJSONObject("data");
        JSONArray list=(data==null?response:data).getJSONArray("models");
        LinkedHashSet<String> ids=new LinkedHashSet<>();
        for(int i=0;i<list.length();i++){
            JSONObject m=list.optJSONObject(i);
            if(m==null||(!m.isNull("kind")&&!"chat".equals(m.optString("kind")))||!m.optBoolean("enabled",true)||!m.optBoolean("ok",true))continue;
            for(String key:new String[]{"modelId","model_id","id"}){
                Object id=m.opt(key);if(id instanceof String&&!((String)id).trim().isEmpty()){ids.add((String)id);break;}
            }
        }
        return new ArrayList<>(ids);
    }
    static JSONArray turn(JSONArray history,String text)throws JSONException {
        return new JSONArray(history.toString()).put(new JSONObject().put("role","user").put("content",text));
    }
    static JSONObject payload(String model,JSONArray turns)throws JSONException {
        return new JSONObject().put("model",model).put("messages",turns).put("stream",false);
    }
    /** Streamed variant: the phone paints each delta instead of waiting for the full text. */
    static JSONObject streamPayload(String model,JSONArray turns)throws JSONException {
        return new JSONObject().put("model",model).put("messages",turns).put("stream",true);
    }
    /** One SSE `data:` payload. Null means "keep reading": empty keep-alive, role-only
     *  first chunk and a closing [DONE] all carry no text. */
    static String delta(String data)throws JSONException {
        if(data==null)return null;
        String body=data.trim();
        if(body.isEmpty()||body.equals("[DONE]"))return null;
        JSONObject chunk=new JSONObject(body);
        if(chunk.has("error"))throw new JSONException("Stream reported an error");
        JSONArray choices=chunk.optJSONArray("choices");
        if(choices==null||choices.length()==0)return null;
        JSONObject choice=choices.optJSONObject(0);
        if(choice==null)return null;
        JSONObject part=choice.optJSONObject("delta");
        if(part==null)return null;
        Object content=part.opt("content");
        if(content instanceof String)return (String)content;
        if(content instanceof JSONArray){
            StringBuilder text=new StringBuilder();
            JSONArray parts=(JSONArray)content;
            for(int i=0;i<parts.length();i++){
                JSONObject p=parts.optJSONObject(i);
                if(p!=null&&"text".equals(p.optString("type"))&&p.opt("text") instanceof String)text.append(p.getString("text"));
            }
            return text.length()==0?null:text.toString();
        }
        return null;
    }
    static String reply(JSONObject response)throws JSONException {
        Object content=response.getJSONArray("choices").getJSONObject(0).getJSONObject("message").get("content");
        StringBuilder text=new StringBuilder();
        if(content instanceof String)text.append(content);
        else if(content instanceof JSONArray){JSONArray parts=(JSONArray)content;for(int i=0;i<parts.length();i++){
            JSONObject p=parts.optJSONObject(i);if(p!=null&&"text".equals(p.optString("type"))&&p.opt("text") instanceof String)text.append(p.getString("text"));
        }}
        if(text.toString().trim().isEmpty())throw new JSONException("Expected a textual completion");
        return text.toString();
    }
}
